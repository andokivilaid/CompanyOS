/**
 * Agents as principals.
 * Maps to `AGP-1` … `AGP-12` in tests/spec/end-to-end.md §32.
 *
 * Black box: real HTTP to the running API, the real `kortix` CLI as a process,
 * real `git` through the Kortix Git proxy. No API handler is imported.
 *
 * Agent-session credentials: the local profile has no sandbox provider, so no
 * local route reaches `mintSessionToken`. `AgentPrincipalsWorld.mintAgentSession`
 * (tests/src/fixtures/agent-principals.ts) reproduces the production token row:
 * an API-minted secret, the service account from the real
 * `ensureAgentServiceAccount` (via `GET /iam/agent-identities`), the agent grant
 * written by the SERVER from kortix.yaml (connector-gateway reconciliation),
 * and `on_behalf_of_user_id`. Read that file's header for what the fixture does
 * NOT exercise.
 *
 * There is no project switch: every governed agent session authorizes as its
 * agent.
 *
 * Denials follow spec §4: `403 { code, action }`.
 */
import { createPublicKey, verify } from 'node:crypto';
import { flow } from '../core/flow';
import { waitFor } from '../core/poll';
import type { FlowContext, Principal, TeamFixture } from '../core/types';
import { CliSandbox } from '../fixtures/cli';
import {
  AgentPrincipalsWorld,
  type AgentSession,
  assertDenial,
  git,
  insertSession,
  rawRequest,
} from '../fixtures/agent-principals';
import { serveFixtureRepoLocally } from '../fixtures/local-git';

type Grant = string[] | 'all' | 'none';
interface AgentDecl {
  kortix_permissions?: Grant;
  kortix_cli?: Grant;
  connectors?: Grant;
  apps?: Grant;
  secrets?: Grant;
  subagents?: Grant;
  skills?: Grant;
}

/** A kortix.yaml. `kortix` stays declared with no grant (deny by default). */
function manifest(agents: Record<string, AgentDecl>, tail = ''): string {
  let text = 'project:\n  name: example-org-agp\ndefault_agent: kortix\nagents:\n  kortix: {}\n';
  for (const [name, decl] of Object.entries(agents)) {
    const entries = Object.entries(decl);
    if (entries.length === 0) {
      text += `  ${name}: {}\n`;
      continue;
    }
    text += `  ${name}:\n`;
    for (const [key, value] of entries) text += `    ${key}: ${JSON.stringify(value)}\n`;
  }
  return text + tail;
}

async function governedWorld(ctx: FlowContext, opts: { enterprise?: boolean } = {}) {
  const team = await ctx.fixtures.team(opts.enterprise ? { enterprise: true } : undefined);
  const project = await team.project({ managedGit: true });
  const world = await AgentPrincipalsWorld.open(ctx, { accountId: team.id, projectId: project.id });
  return { team, project, world };
}

/** A project member (project role `member`) of the team. */
async function projectMember(team: TeamFixture, projectId: string): Promise<Principal> {
  const member = await team.addMember('member');
  await team.grantProjectRole(projectId, member.userId!, 'member');
  return member;
}

const filesOf = (s: AgentSession, projectId: string) =>
  s.client.get('/v1/workspaces/:projectId/files', { params: { projectId } });
const secretsOf = (s: AgentSession, projectId: string) =>
  s.client.get('/v1/workspaces/:projectId/secrets', { params: { projectId } });

/** The session-token environment the sandbox gives the CLI. */
function cliEnv(ctx: FlowContext, s: AgentSession, projectId: string): Record<string, string> {
  return { KORTIX_TOKEN: s.secret, KORTIX_PROJECT_ID: projectId, KORTIX_API_URL: ctx.env.apiUrl };
}

async function bindCeiling(
  ctx: FlowContext,
  world: AgentPrincipalsWorld,
  by: Principal,
  agent: string,
  roleKey: string,
): Promise<string> {
  const serviceAccountId = await world.serviceAccountId(agent);
  const r = await ctx.client.as(by).post(
    '/v1/accounts/:accountId/iam/assignments',
    {
      principal_type: 'service_account',
      principal_id: serviceAccountId,
      role_key: roleKey,
      scope_type: 'project',
      scope_id: world.projectId,
    },
    { params: { accountId: world.accountId } },
  );
  r.status(201).body().has('$.principal_id', serviceAccountId).has('$.role_key', roleKey);
  return r.json<{ assignment_id: string }>().assignment_id;
}

/** Poll until `probe` returns true (IAM caches refresh within 15 s). */
async function eventually(description: string, probe: () => Promise<{ ok: boolean; detail: string }>): Promise<void> {
  const deadline = Date.now() + 20_000;
  let detail = '';
  while (Date.now() < deadline) {
    const result = await probe();
    if (result.ok) return;
    detail = result.detail;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`${description} did not hold within 20 s: ${detail}`);
}

// ── AGP-1 — `kortix_permissions` is the grant; `kortix_cli` is a retired key ──
flow(
  'AGP-1',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      'POST /v1/workspaces/:projectId/manifest/validate',
      'PUT /v1/workspaces/:projectId/agents/:agentName/config',
      'POST /v1/accounts/tokens',
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'GET /v1/workspaces/:projectId/files',
      'GET /v1/workspaces/:projectId/secrets',
    ],
  },
  async (ctx) => {
    const { world } = await governedWorld(ctx);
    const validate = (raw: string) =>
      world.owner.post('/v1/workspaces/:projectId/manifest/validate', { raw }, { params: { projectId: world.projectId } });
    type Issue = { path: string; message: string; severity: 'error' | 'warning' };
    const canonical = manifest({ modern: { kortix_permissions: ['project.file.read'] } });
    const retired = manifest({ legacy: { kortix_cli: ['project.file.read'] } });
    const sandbox = new CliSandbox('agp1');
    try {
      // Runtime first: the agent-config PUT below reads kortix.yaml through the
      // project mirror, and GET /iam/agent-identities reads that mirror without
      // forcing a refresh (up to 60 s stale).
      let modern!: AgentSession;
      await ctx.step('commit `modern` with kortix_permissions [project.file.read]; the server stores it as the `permissions` grant', async () => {
        await world.writeManifest(canonical);
        modern = await world.mintAgentSession({ agent: 'modern', launcher: ctx.P.OWNER });
        if (JSON.stringify(modern.grant?.permissions) !== JSON.stringify(['project.file.read'])) {
          throw new Error(`stored grant lacks permissions ["project.file.read"]: ${JSON.stringify(modern.grant)}`);
        }
      });

      await ctx.step('the agent reads files (200) and is refused secrets with 403 agent_scope_insufficient', async () => {
        (await filesOf(modern, world.projectId)).status(200);
        assertDenial(await secretsOf(modern, world.projectId), 'agent_scope_insufficient', 'project.secret.read');
      });

      await ctx.step('kortix_permissions validates with no issue on the agent', async () => {
        const r = await validate(canonical);
        r.status(200).body().has('$.valid', true);
        const issues = r.json<{ issues: Issue[] }>().issues.filter((i) => i.path.startsWith('agents.modern.kortix_permissions'));
        if (issues.length) throw new Error(`canonical key produced issues: ${JSON.stringify(issues)}`);
      });

      await ctx.step('group wildcard validates, persists resolved leaves and grants only its group through HTTP', async () => {
        const grouped = manifest({ modern: { kortix_permissions: ['workspace.file.*'] } });
        (await validate(grouped)).status(200).body().has('$.valid', true);
        (await validate(manifest({ modern: { kortix_permissions: ['workspace.files.*'] } }))).status(200).body().has('$.valid', false);
        await world.writeManifest(grouped);
        const groupedRun = await world.mintAgentSession({ agent: 'modern', launcher: ctx.P.OWNER });
        if (JSON.stringify(groupedRun.grant?.permissions) !== JSON.stringify(['project.file.read', 'project.file.write'])) {
          throw new Error('group grant did not persist the file permission leaves');
        }
        (await filesOf(groupedRun, world.projectId)).status(200);
        assertDenial(await secretsOf(groupedRun, world.projectId), 'agent_scope_insufficient', 'project.secret.read');
        sandbox.writeFile('kortix.yaml', grouped);
        const result = await sandbox.run(['validate', '--json', '--no-dockerfile-lint']);
        if (result.exitCode !== 0) throw new Error(`group CLI validation failed: ${result.all.slice(0, 600)}`);
      });

      await ctx.step('kortix_cli is deprecated: valid, one warning at agents.legacy.kortix_cli with fix agent-kortix-cli; a write that sets it against a different kortix_permissions answers 400', async () => {
        const r = await validate(retired);
        r.status(200).body().has('$.valid', true);
        const issues = r.json<{ issues: Array<Issue & { fix?: string }> }>().issues;
        const warning = issues.find((i) => i.path === 'agents.legacy.kortix_cli');
        if (!warning || warning.severity !== 'warning' || warning.fix !== 'agent-kortix-cli' || !/kortix_permissions/.test(warning.message)) {
          throw new Error(`expected a deprecation warning naming kortix_permissions, got ${JSON.stringify(issues)}`);
        }
        const put = await world.owner.put(
          '/v1/workspaces/:projectId/agents/:agentName/config',
          { kortix_cli: ['project.file.read'], kortix_permissions: ['project.secret.read'] },
          { params: { projectId: world.projectId, agentName: 'modern' }, timeoutMs: 60_000 },
        );
        put.status(400);
      });

      await ctx.step('real CLI `kortix validate --json`: kortix_permissions exits 0; kortix_cli exits 0 with the deprecation warning', async () => {
        sandbox.writeFile('kortix.yaml', canonical);
        const ok = await sandbox.run(['validate', '--json', '--no-dockerfile-lint']);
        if (ok.exitCode !== 0) throw new Error(`canonical: exit ${ok.exitCode}: ${ok.all.slice(0, 600)}`);
        sandbox.writeFile('kortix.yaml', retired);
        const old = await sandbox.run(['validate', '--json', '--no-dockerfile-lint']);
        if (old.exitCode !== 0) throw new Error(`kortix_cli: expected exit 0, got ${old.exitCode}: ${old.all.slice(0, 600)}`);
        const report = JSON.parse(old.stdout.trim()) as { valid: boolean; issues: Array<Issue & { fix?: string }> };
        if (!report.issues.some((i) => i.severity === 'warning' && i.path === 'agents.legacy.kortix_cli' && i.fix === 'agent-kortix-cli')) {
          throw new Error(`CLI report lacks the kortix_cli deprecation warning: ${old.stdout.slice(0, 600)}`);
        }
      });
    } finally {
      sandbox.dispose();
      await world.close();
    }
  },
);

// ── AGP-2 — flag ON: the agent's own authority, independent of the launcher ──
flow(
  'AGP-2',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      'POST /v1/workspaces/:projectId/resource-grants',
      'POST /v1/accounts/tokens',
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'GET /v1/workspaces/:projectId/files',
      'GET /v1/workspaces/:projectId/secrets',
      'GET /v1/workspaces/:projectId/sessions',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await governedWorld(ctx);
    const member = await projectMember(team, project.id);
    const sandbox = new CliSandbox('agp2');
    try {
      await ctx.step('commit agent `reader` with kortix_permissions [project.file.read]; grant the member run(reader)', async () => {
        await world.writeManifest(manifest({ reader: { kortix_permissions: ['project.file.read'] } }));
        await world.grantRun('reader', member);
      });

      await ctx.step('the member alone (own JWT) is refused files: 403 project_role_insufficient', async () => {
        const r = await ctx.client.as(member).get('/v1/workspaces/:projectId/files', { params: { projectId: project.id } });
        assertDenial(r, 'project_role_insufficient', 'project.file.read');
      });

      let memberRun!: AgentSession;
      await ctx.step('the member launches `reader`: its session token lists files → 200', async () => {
        memberRun = await world.mintAgentSession({ agent: 'reader', launcher: member });
        const r = await filesOf(memberRun, project.id);
        r.status(200);
        if (!Array.isArray(r.json<unknown>())) throw new Error(`files did not return a list: ${r.text().slice(0, 300)}`);
      });

      await ctx.step('real CLI `kortix files ls` with the member-launched session token exits 0 and prints kortix.yaml', async () => {
        const r = await sandbox.run(['files', 'ls'], { env: cliEnv(ctx, memberRun, project.id) });
        if (r.exitCode !== 0 || !r.stdout.includes('kortix.yaml')) {
          throw new Error(`kortix files ls: exit ${r.exitCode}: ${r.all.slice(0, 600)}`);
        }
      });

      await ctx.step('the owner launches the same agent: an action outside the list → 403 agent_scope_insufficient', async () => {
        const ownerRun = await world.mintAgentSession({ agent: 'reader', launcher: ctx.P.OWNER });
        assertDenial(await secretsOf(ownerRun, project.id), 'agent_scope_insufficient', 'project.secret.read');
        assertDenial(
          await ownerRun.client.get('/v1/workspaces/:projectId/sessions', { params: { projectId: project.id } }),
          'agent_scope_insufficient',
          'project.session.read',
        );
        (await filesOf(ownerRun, project.id)).status(200);
      });

      await ctx.step('the member-launched run gets the same answer for the same out-of-list action', async () => {
        assertDenial(await secretsOf(memberRun, project.id), 'agent_scope_insufficient', 'project.secret.read');
      });
    } finally {
      sandbox.dispose();
      await world.close();
    }
  },
);

// ── AGP-4 — the ceiling: IAM role bound to the agent's service account ───────
flow(
  'AGP-4',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      'POST /v1/accounts/tokens',
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'POST /v1/accounts/:accountId/iam/assignments',
      'GET /v1/accounts/:accountId/iam/assignments',
      'DELETE /v1/accounts/:accountId/iam/assignments/:assignmentId',
      'GET /v1/workspaces/:projectId',
      'GET /v1/workspaces/:projectId/files',
      'GET /v1/workspaces/:projectId/sessions',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await governedWorld(ctx);
    const admin = await team.addMember('admin');
    try {
      await ctx.step('commit `auditor` with kortix_permissions [project.file.read, project.session.read]', async () => {
        await world.writeManifest(manifest({
          auditor: { kortix_permissions: ['project.file.read', 'project.session.read'] },
        }));
      });
      const run = await world.mintAgentSession({ agent: 'auditor', launcher: ctx.P.OWNER });
      const sessionsOf = () => run.client.get('/v1/workspaces/:projectId/sessions', { params: { projectId: project.id } });

      await ctx.step('with no binding the default ceiling applies: files 200, sessions 200', async () => {
        (await filesOf(run, project.id)).status(200);
        (await sessionsOf()).status(200);
      });

      let assignmentId = '';
      await ctx.step("an account admin binds system role `member` to auditor's service account; read-back lists it", async () => {
        assignmentId = await bindCeiling(ctx, world, admin, 'auditor', 'member');
        const serviceAccountId = await world.serviceAccountId('auditor');
        const list = await ctx.client.as(admin).get('/v1/accounts/:accountId/iam/assignments', {
          params: { accountId: team.id },
          query: { principal_type: 'service_account', principal_id: serviceAccountId },
        });
        list.status(200);
        const rows = list.json<{ assignments: Array<{ assignment_id: string; role_key: string }> }>().assignments;
        if (!rows.some((a) => a.assignment_id === assignmentId && a.role_key === 'member')) {
          throw new Error(`assignment not listed: ${list.text().slice(0, 400)}`);
        }
      });

      await ctx.step('files (listed, outside `member`) → 403 agent_ceiling_insufficient', async () => {
        await eventually('ceiling denial', async () => {
          const r = await filesOf(run, project.id);
          const body = r.statusCode === 403 ? r.json<any>() : null;
          return { ok: body?.code === 'agent_ceiling_insufficient', detail: `${r.statusCode} ${r.text().slice(0, 200)}` };
        });
        assertDenial(await filesOf(run, project.id), 'agent_ceiling_insufficient', 'project.file.read');
      });

      await ctx.step('a system role is a working ceiling, not a trap: project.read 200 and sessions (inside `member`) 200', async () => {
        (await run.client.get('/v1/workspaces/:projectId', { params: { projectId: project.id } })).status(200);
        // The principal cache (15 s) is invalidated only on the replica that
        // took the write, so another replica can still see the binding without
        // its role until its own entry expires.
        await eventually('sessions inside the `member` ceiling', async () => {
          const r = await sessionsOf();
          return { ok: r.statusCode === 200, detail: `${r.statusCode} ${r.text().slice(0, 200)}` };
        });
      });

      await ctx.step('an agent with no role reaches every agent action, so the admin (who lacks some) cannot remove its only binding → 403 grant_exceeds_own_access; the owner removes it; files returns to 200', async () => {
        const unbind = (by: Principal) =>
          ctx.client.as(by).del('/v1/accounts/:accountId/iam/assignments/:assignmentId', { params: { accountId: team.id, assignmentId } });
        (await unbind(admin)).status(403).body().has('$.code', 'grant_exceeds_own_access');
        (await unbind(ctx.P.OWNER)).status([200, 204]);
        await eventually('ceiling removal', async () => {
          const files = await filesOf(run, project.id);
          return { ok: files.statusCode === 200, detail: `${files.statusCode} ${files.text().slice(0, 200)}` };
        });
      });
    } finally {
      await world.close();
    }
  },
);

// ── AGP-5 — permissions decide: members.manage is ordinary; delete and minting are HUMAN_ONLY ──
flow(
  'AGP-5',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      'POST /v1/accounts/tokens',
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'PUT /v1/workspaces/:projectId/access/:userId',
      'GET /v1/workspaces/:projectId/access',
      'POST /v1/workspaces/:projectId/cli-token',
      'DELETE /v1/workspaces/:projectId',
      'GET /v1/workspaces/:projectId',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await governedWorld(ctx);
    const member = await projectMember(team, project.id);
    try {
      await ctx.step('commit `viewer` [members.read], `steward` [members.read, members.manage] and `root` (all)', async () => {
        await world.writeManifest(manifest({
          viewer: { kortix_permissions: ['project.members.read'] },
          steward: { kortix_permissions: ['project.members.read', 'project.members.manage'] },
          root: { kortix_permissions: 'all' },
        }));
      });
      const viewer = await world.mintAgentSession({ agent: 'viewer', launcher: ctx.P.OWNER });
      const steward = await world.mintAgentSession({ agent: 'steward', launcher: ctx.P.OWNER });
      const root = await world.mintAgentSession({ agent: 'root', launcher: ctx.P.OWNER });
      const setRole = (s: AgentSession, role: string) =>
        s.client.put('/v1/workspaces/:projectId/access/:userId', { role },
          { params: { projectId: project.id, userId: member.userId! } });
      const memberRole = async () => {
        const r = await world.owner.get('/v1/workspaces/:projectId/access', { params: { projectId: project.id } });
        r.status(200);
        const text = r.text();
        const body = r.json<any>();
        const rows: any[] = Array.isArray(body) ? body : (body.members ?? body.access ?? body.entries ?? []);
        const row = rows.find((m) => m.user_id === member.userId || m.userId === member.userId);
        if (!row) throw new Error(`member missing from access list: ${text.slice(0, 400)}`);
        return String(row.role ?? row.project_role ?? '');
      };

      await ctx.step('without project.members.manage the agent is refused: 403 agent_scope_insufficient; the member stays `member`', async () => {
        assertDenial(await setRole(viewer, 'manager'), 'agent_scope_insufficient', 'project.members.manage');
        const role = await memberRole();
        if (role !== 'member' && role !== 'user') throw new Error(`member role changed to ${role}`);
      });

      await ctx.step('an explicitly listed project.members.manage promotes the member (2xx); read-back says `manager`', async () => {
        const r = await setRole(steward, 'manager');
        if (r.statusCode < 200 || r.statusCode >= 300) throw new Error(`steward promote: ${r.statusCode} ${r.text().slice(0, 400)}`);
        const role = await memberRole();
        if (role !== 'manager') throw new Error(`member role is ${role}, expected manager`);
      });

      await ctx.step('`all` with no rule: changing a role administers the workspace, so it asks by default → 202, held; read-back still `manager`', async () => {
        const r = await setRole(root, 'member');
        if (r.statusCode !== 202) throw new Error(`root demote: ${r.statusCode} ${r.text().slice(0, 400)}`);
        if (r.json<{ status?: string }>().status !== 'pending_approval') throw new Error(`root demote: ${r.text().slice(0, 400)}`);
        const role = await memberRole();
        if (role !== 'manager') throw new Error(`member role is ${role}, expected manager`);
      });

      await ctx.step('HUMAN_ONLY (minting credentials): `all` cannot mint a project token (403 agent_human_only_action)', async () => {
        const r = await root.client.post('/v1/workspaces/:projectId/cli-token', {}, { params: { projectId: project.id } });
        assertDenial(r, 'agent_human_only_action', 'project.credentials.issue');
      });

      await ctx.step('always ask: `all` deleting the workspace → 202, held for a person; it stays active', async () => {
        const r = await root.client.del('/v1/workspaces/:projectId', { params: { projectId: project.id } });
        r.status(202).body().has('$.status', 'pending_approval').has('$.operation', 'workspaces.delete');
        const read = await world.owner.get('/v1/workspaces/:projectId', { params: { projectId: project.id } });
        read.status(200).body().has('$.status', 'active');
      });
    } finally {
      await world.close();
    }
  },
);

// ── AGP-6 — manual trigger fire needs run(firer, agent); the run has no human ──
flow(
  'AGP-6',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 240_000,
    routes: [
      'POST /v1/workspaces/:projectId/resource-grants',
      'POST /v1/accounts/tokens',
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'GET /v1/workspaces/:projectId/triggers',
      'POST /v1/workspaces/:projectId/triggers',
      'POST /v1/accounts/:accountId/iam/roles',
      'POST /v1/accounts/:accountId/iam/policies',
      'POST /v1/workspaces/:projectId/triggers/:slug/fire',
      'POST /v1/workspaces/:projectId/events',
      'GET /v1/workspaces/:projectId/events/:eventId',
      'POST /v1/accounts/:accountId/iam/assignments',
      'GET /v1/workspaces/:projectId/files',
      'GET /v1/workspaces/:projectId/sessions',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await governedWorld(ctx, { enterprise: true });
    const member = await projectMember(team, project.id);
    const admin = await team.addMember('admin');
    const nightly: AgentDecl = { kortix_permissions: ['project.file.read', 'project.session.read'] };
    try {
      await world.fund();
      const { randomUUID } = await import('node:crypto');
      const pinnedSessionId = randomUUID();
      let run!: AgentSession;
      await ctx.step('commit agent `nightly` and a trigger pinned to a trigger-run session of it', async () => {
        // One commit: an API replica refreshes its mirror for unforced reads at
        // most every 60 s, so a second manifest commit could be read stale.
        await world.writeManifest(manifest(
          { nightly },
          `triggers:\n  - slug: agp-nightly\n    type: cron\n    cron: "0 9 * * *"\n    prompt: summarize open work\n    agent: nightly\n    session_mode: pinned\n    session_id: ${pinnedSessionId}\n` +
            // An event handler that prompts the same pinned run: an emit starts its agent, `nightly`, never the declared `default`.
            `  - slug: agp-nightly-events\n    on: { event: "agp.check.*" }\n    run: { prompt: "handle the check", session: pinned, session_id: ${pinnedSessionId} }\n`,
        ));
        run = await world.mintAgentSession({ agent: 'nightly', launcher: null, sessionId: pinnedSessionId });
        const r = await world.owner.get('/v1/workspaces/:projectId/triggers', { params: { projectId: project.id } });
        r.status(200);
        const trigger = r.json<{ triggers: Array<{ slug: string; agent: string; session_id: string | null }> }>().triggers
          .find((t) => t.slug === 'agp-nightly');
        if (!trigger || trigger.agent !== 'nightly' || trigger.session_id !== pinnedSessionId) {
          throw new Error(`trigger not listed as declared: ${r.text().slice(0, 400)}`);
        }
      });

      const fire = () =>
        ctx.client.as(member).post('/v1/workspaces/:projectId/triggers/:slug/fire', {},
          { params: { projectId: project.id, slug: 'agp-nightly' } });
      const queued = async () =>
        (await world.db.query(
          "SELECT command_id, source FROM kortix.session_lifecycle_commands WHERE session_id = $1 AND source LIKE 'trigger:%'",
          [run.sessionId],
        )).rows;

      await ctx.step('a member without run(nightly) fires the trigger → 403 agent_not_accessible; nothing is queued', async () => {
        const r = await fire();
        assertDenial(r, 'agent_not_accessible');
        if (typeof r.json<any>().action !== 'string') throw new Error(`denial has no action: ${r.text()}`);
        const rows = await queued();
        if (rows.length) throw new Error(`a denied fire queued ${rows.length} command(s)`);
      });

      const pinTrigger = (slug: string) =>
        ctx.client.as(member).post('/v1/workspaces/:projectId/triggers',
          { slug, name: slug, type: 'cron', cron: '0 10 * * *', prompt_template: 'pinned check', session_mode: 'pinned', session_id: run.sessionId },
          { params: { projectId: project.id } });

      await ctx.step("a member who may create triggers but not run nightly pins one to the nightly run → 403: the pinned session's agent is asked", async () => {
        // The member role reads and fires triggers; a custom role adds create, never an agent grant.
        const role = (await world.owner.post('/v1/accounts/:accountId/iam/roles',
          { key: 'trigger_author', name: 'trigger_author', resourceType: 'project', actions: ['project.trigger.create', 'project.file.write'] },
          { params: { accountId: world.accountId } })).status(201).json<{ role_id: string }>();
        (await world.owner.post('/v1/accounts/:accountId/iam/policies',
          { principalType: 'member', principalId: member.userId, roleId: role.role_id, scopeType: 'project', scopeId: project.id },
          { params: { accountId: world.accountId } })).status(201);
        // A session every member may read (Strix's case: pinning to a teammate's readable session).
        await world.db.query("UPDATE kortix.project_sessions SET visibility = 'project' WHERE session_id = $1", [run.sessionId]);
        assertDenial(await pinTrigger('agp-pin-denied'), 'no_agent_access');
      });

      await ctx.step("a member without run(nightly) emits an event the pinned handler hears → the run is skipped: the pinned session's agent is asked", async () => {
        const r = await ctx.client.as(member).post('/v1/workspaces/:projectId/events', { type: 'agp.check.sent', data: { n: 1 } }, { params: { projectId: project.id } });
        r.status(201);
        const [emitted] = r.json<{ events: Array<{ id: string }> }>().events;
        const detail = (await world.owner.get('/v1/workspaces/:projectId/events/:eventId', { params: { projectId: project.id, eventId: emitted!.id } }))
          .status(200).json<{ handlers: Array<{ trigger: string; status: string; reason: string | null }> }>();
        const handler = detail.handlers.find((h) => h.trigger === 'agp-nightly-events');
        if (handler?.status !== 'skipped' || !handler.reason?.includes('nightly')) throw new Error(`pinned emit: ${JSON.stringify(detail.handlers)}`);
      });

      await ctx.step('with run(member, nightly) the fire is accepted (202) and a prompt is queued for the pinned run', async () => {
        await world.grantRun('nightly', member);
        const r = await fire();
        r.status(202).body().has('$.session_id', run.sessionId);
        const rows = await queued();
        if (rows.length !== 1 || rows[0].source !== 'trigger:manual') {
          throw new Error(`expected one trigger:manual command, got ${JSON.stringify(rows)}`);
        }
      });

      await ctx.step('with run(nightly) and no grant on the default agent, the member pins a trigger to the nightly run (201)', async () => {
        (await pinTrigger('agp-pin-allowed')).status(201);
      });

      await ctx.step("the trigger run's token has no human: on_behalf_of_user_id is NULL", async () => {
        const onBehalfOf = await world.readOnBehalfOf(run.sessionId);
        if (onBehalfOf !== null) throw new Error(`trigger run acts on behalf of ${onBehalfOf}`);
      });

      await ctx.step('it authorizes as `nightly`, not as the account owner: a `member` ceiling on nightly denies files', async () => {
        (await filesOf(run, project.id)).status(200);
        await bindCeiling(ctx, world, admin, 'nightly', 'member');
        await eventually('ceiling on trigger run', async () => {
          const r = await filesOf(run, project.id);
          return { ok: r.statusCode === 403, detail: `${r.statusCode} ${r.text().slice(0, 200)}` };
        });
        assertDenial(await filesOf(run, project.id), 'agent_ceiling_insufficient', 'project.file.read');
        await eventually('sessions inside the `member` ceiling', async () => {
          const r = await run.client.get('/v1/workspaces/:projectId/sessions', { params: { projectId: project.id } });
          return { ok: r.statusCode === 200, detail: `${r.statusCode} ${r.text().slice(0, 200)}` };
        });
      });
    } finally {
      await world.close();
    }
  },
);

// ── AGP-7 — a child session needs run(on_behalf_of, child); no human → its own agent, or one a person allowed (`@call`) ──
flow(
  'AGP-7',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      'POST /v1/workspaces/:projectId/resource-grants',
      'POST /v1/accounts/tokens',
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'POST /v1/workspaces/:projectId/sessions',
      'PUT /v1/connectors/projects/:projectId/connectors/:slug/policies',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await governedWorld(ctx);
    const member = await projectMember(team, project.id);
    try {
      await world.fund();
      const starter = ['project.session.start', 'project.session.read', 'project.agent.read'];
      await ctx.step('commit `coordinator` (may start sessions; its deprecated `subagents: [worker]` grants nothing), `worker` and `vault` (secrets); the member may run coordinator only', async () => {
        await world.writeManifest(manifest({
          coordinator: { kortix_permissions: starter, subagents: ['worker'] },
          worker: { kortix_permissions: ['project.session.read'] },
          vault: { kortix_permissions: ['project.secret.read'] },
        }));
        await world.grantRun('coordinator', member);
      });
      const spawn = (s: AgentSession, agent: string) =>
        s.client.post('/v1/workspaces/:projectId/sessions', { agent_name: agent }, { params: { projectId: project.id } });
      /** Past the run gate: created (201/202), the local profile's no-sandbox 503, or its no-model 409 (SESS-64). */
      const passedGate = (r: { statusCode: number; json<T>(): T; text(): string }) => {
        const code = r.statusCode === 503 || r.statusCode === 409 ? r.json<any>().code : null;
        if (!(r.statusCode === 201 || r.statusCode === 202 || code === 'KORTIX_URL_UNREACHABLE' || code === 'no_model_available')) {
          throw new Error(`expected the run gate to pass, got ${r.statusCode} ${r.text().slice(0, 300)}`);
        }
      };
      const vaultSessions = async () =>
        Number((await world.db.query(
          "SELECT count(*)::int AS n FROM kortix.project_sessions WHERE project_id = $1 AND agent_name = 'vault'",
          [project.id],
        )).rows[0].n);

      await ctx.step('baseline: the member (own JWT) cannot start `vault` → 403', async () => {
        const r = await ctx.client.as(member).post('/v1/workspaces/:projectId/sessions', { agent_name: 'vault' },
          { params: { projectId: project.id } });
        r.status(403);
      });

      const humanRun = await world.mintAgentSession({ agent: 'coordinator', launcher: member });
      await ctx.step("the member's coordinator run spawns `vault` → 403 agent_not_accessible; no vault session exists", async () => {
        assertDenial(await spawn(humanRun, 'vault'), 'agent_not_accessible');
        if ((await vaultSessions()) !== 0) throw new Error('a denied spawn created a vault session');
      });
      await ctx.step("the member's coordinator run spawns `coordinator` → passes the run gate", async () => {
        passedGate(await spawn(humanRun, 'coordinator'));
      });

      const triggerRun = await world.mintAgentSession({ agent: 'coordinator', launcher: null });
      await ctx.step('a trigger run of coordinator (no human, no rule) spawns `vault` → 403 agent_boundary', async () => {
        assertDenial(await spawn(triggerRun, 'vault'), 'agent_boundary');
        if ((await vaultSessions()) !== 0) throw new Error('a denied spawn created a vault session');
      });
      await ctx.step('a trigger run of coordinator spawns `coordinator` (Y == X) → passes the run gate', async () => {
        passedGate(await spawn(triggerRun, 'coordinator'));
      });

      // Which agents an unattended run calls is a person's rule on the Kortix connector, never kortix.yaml.
      await ctx.step("the trigger run's stored grant carries no subagents list, and `worker` (named only in the deprecated key) → 403 agent_boundary", async () => {
        if (triggerRun.grant && 'subagents' in triggerRun.grant) throw new Error(`the grant still carries subagents: ${JSON.stringify(triggerRun.grant)}`);
        assertDenial(await spawn(triggerRun, 'worker'), 'agent_boundary');
      });
      const kortixRules = async (policies: { match: string; action: string }[]) =>
        (await world.owner.put('/v1/connectors/projects/:projectId/connectors/:slug/policies', { policies },
          { params: { projectId: project.id, slug: 'kortix' }, timeoutMs: 60_000 })).status(200);
      await ctx.step('a person allows `worker` (`@call.worker: always_run` on the Kortix connector) → the trigger run spawns `worker` past the run gate; `vault` stays 403 agent_boundary', async () => {
        await kortixRules([{ match: '@call.worker', action: 'always_run' }]);
        passedGate(await spawn(triggerRun, 'worker'));
        assertDenial(await spawn(triggerRun, 'vault'), 'agent_boundary');
      });
      await ctx.step("the member's coordinator run spawns `worker` → 403 agent_not_accessible: a rule never widens what the person may run", async () => {
        assertDenial(await spawn(humanRun, 'worker'), 'agent_not_accessible');
      });
      await ctx.step('`@call: block` on the Kortix connector → the member\'s coordinator run spawns `coordinator` still passes (itself), and `worker` by name still passes for the trigger run (a rule by name decides first)', async () => {
        await kortixRules([{ match: '@call', action: 'block' }, { match: '@call.worker', action: 'always_run' }]);
        passedGate(await spawn(humanRun, 'coordinator'));
        passedGate(await spawn(triggerRun, 'worker'));
      });
    } finally {
      await world.close();
    }
  },
);

// ── AGP-8 — personal resources: owner == on_behalf_of AND private session ─────
flow(
  'AGP-8',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 240_000,
    routes: [
      'POST /v1/workspaces/:projectId/resource-grants',
      'PATCH /v1/accounts/:accountId/iam/session-oversight',
      'POST /v1/accounts/tokens',
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'GET /v1/connectors/workspaces/:projectId/connectors/:slug/accounts',
      'POST /v1/workspaces/:projectId/sessions/:sessionId/prompts',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await governedWorld(ctx);
    const human = await projectMember(team, project.id);
    const admin = await team.addMember('admin');
    const slug = `agp-mail-${Date.now().toString(36)}`;
    const PERSONAL = 'example-org personal inbox';
    const SHARED = 'example-org shared inbox';
    try {
      await world.fund();
      await ctx.step('commit `assistant` with connectors [the mail connector]; the human may run it; oversight on', async () => {
        await world.writeManifest(manifest({ assistant: { kortix_permissions: ['project.session.read'], connectors: [slug] } }));
        await world.grantRun('assistant', human);
        const oversight = await world.owner.patch('/v1/accounts/:accountId/iam/session-oversight', { enabled: true },
          { params: { accountId: team.id } });
        oversight.status(200).body().has('$.enabled', true);
      });
      await ctx.step("seed the connector with one shared account and one account owned by the human", async () => {
        const connector = await world.db.query<{ connector_id: string }>(
          `INSERT INTO kortix.connectors (account_id, project_id, slug, name, provider_type, config, status)
           VALUES ($1, $2, $3, 'Example Mail', 'openapi', $4::jsonb, 'active') RETURNING connector_id`,
          [team.id, project.id, slug, JSON.stringify({ base_url: 'https://mail.example.test', auth: { type: 'none' } })],
        );
        const connectorId = connector.rows[0]!.connector_id;
        await world.db.query(
          `INSERT INTO kortix.connector_connections
             (account_id, project_id, connector_id, owner_type, owner_id, label, status, is_default, metadata)
           VALUES ($1, $2, $3, 'project', NULL, $4, 'active', true, $6::jsonb),
                  ($1, $2, $3, 'member', $5, $7, 'active', true, $6::jsonb)`,
          [team.id, project.id, connectorId, SHARED, human.userId, JSON.stringify({ provider: 'openapi', connector_slug: slug }), PERSONAL],
        );
      });
      const labels = async (s: AgentSession) => {
        const r = await s.client.get('/v1/connectors/workspaces/:projectId/connectors/:slug/accounts',
          { params: { projectId: project.id, slug } });
        r.status(200);
        return (r.json<{ accounts: Array<{ label: string }> }>().accounts ?? []).map((a) => a.label);
      };
      const expectReach = async (s: AgentSession, personal: boolean, who: string) => {
        const seen = await labels(s);
        if (!seen.includes(SHARED)) throw new Error(`${who}: shared account missing: ${JSON.stringify(seen)}`);
        if (seen.includes(PERSONAL) !== personal) {
          throw new Error(`${who}: personal account ${personal ? 'missing' : 'exposed'}: ${JSON.stringify(seen)}`);
        }
      };

      const privateRun = await world.mintAgentSession({ agent: 'assistant', launcher: human, visibility: 'private' });
      await ctx.step("the human's private session acts on behalf of the human and reaches the human's account", async () => {
        const onBehalfOf = await world.readOnBehalfOf(privateRun.sessionId);
        if (onBehalfOf !== human.userId) throw new Error(`on_behalf_of = ${onBehalfOf}, expected ${human.userId}`);
        await expectReach(privateRun, true, 'private session');
      });
      await ctx.step("the human's shared (project-visible) session does not reach the personal account", async () => {
        const shared = await world.mintAgentSession({ agent: 'assistant', launcher: human, visibility: 'project' });
        await expectReach(shared, false, 'shared session');
      });
      await ctx.step('a trigger run of the same agent does not reach the personal account', async () => {
        const trigger = await world.mintAgentSession({ agent: 'assistant', launcher: null });
        await expectReach(trigger, false, 'trigger session');
      });

      await ctx.step("an admin under session oversight cannot prompt the private session (403 session_read_only); the token still acts for the human", async () => {
        // Oversight reads a private session's chat only: no turn.
        const r = await ctx.client.as(admin).post('/v1/workspaces/:projectId/sessions/:sessionId/prompts', {
          client_message_id: 'agp8-admin',
          message_id: 'msg_0123456789abAgPeIgHtAdMnXy',
          parts: [{ type: 'text', text: 'status please' }],
        }, { params: { projectId: project.id, sessionId: privateRun.sessionId } });
        r.status(403).body().has('$.code', 'session_read_only');
        const onBehalfOf = await world.readOnBehalfOf(privateRun.sessionId);
        if (onBehalfOf !== human.userId) throw new Error(`on_behalf_of = ${onBehalfOf} after the refused admin prompt`);
        await expectReach(privateRun, true, 'private session after the refused admin prompt');
      });
    } finally {
      await world.db.query('DELETE FROM kortix.connectors WHERE project_id = $1 AND slug = $2', [project.id, slug]).catch(() => {});
      await world.close();
    }
  },
);

// ── AGP-9 — a restricted App admits the agents listed in `apps` ─────────────
flow(
  'AGP-9',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      'POST /v1/workspaces/:projectId/apps',
      'PATCH /v1/workspaces/:projectId/apps/:appId/access',
      'GET /v1/workspaces/:projectId/apps/:appId/agents',
      'PUT /v1/workspaces/:projectId/agents/:agentName/scope',
      'DELETE /v1/workspaces/:projectId/apps/:appId',
      'POST /v1/workspaces/:projectId/resource-grants',
      'POST /v1/accounts/tokens',
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await governedWorld(ctx);
    const human = await projectMember(team, project.id);
    const appSlug = ctx.fixtures.name('dashboards').toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 50);
    let appId = '';
    let appUrl = '';
    try {
      await ctx.step('enable Apps; create an App restricted to the owner', async () => {
        const created = await world.owner.post('/v1/workspaces/:projectId/apps', { slug: appSlug, name: 'Example Org dashboards' },
          { params: { projectId: project.id } });
        created.status(201);
        appId = created.json<any>().app_id;
        appUrl = created.json<any>().url;
        const restricted = await world.owner.patch('/v1/workspaces/:projectId/apps/:appId/access',
          { mode: 'restricted', member_ids: [ctx.P.OWNER.userId] },
          { params: { projectId: project.id, appId } });
        restricted.status(200).body().has('$.mode', 'restricted');
      });
      await ctx.step('commit `reporter` with apps [the App] and `bystander` without it; the human may run both', async () => {
        await world.writeManifest(manifest({
          reporter: { kortix_permissions: ['project.app.read'], apps: [appSlug] },
          bystander: { kortix_permissions: ['project.app.read'] },
        }));
        await world.grantRun('reporter', human);
        await world.grantRun('bystander', human);
      });
      await ctx.step('GET /apps/:appId/agents lists `reporter` (grant `listed`) and omits `bystander`', async () => {
        const r = await world.owner.get('/v1/workspaces/:projectId/apps/:appId/agents',
          { params: { projectId: project.id, appId } });
        r.status(200);
        const agents = r.json<{ agents: Array<{ agent_name: string; grant: string; path: string }> }>().agents;
        const names = agents.map((a) => a.agent_name);
        if (JSON.stringify(names) !== JSON.stringify(['reporter'])) {
          throw new Error(`expected exactly [reporter], got ${JSON.stringify(agents)}`);
        }
        if (agents[0]!.grant !== 'listed' || !agents[0]!.path.endsWith('#agents.reporter')) {
          throw new Error(`unexpected grant row ${JSON.stringify(agents[0])}`);
        }
      });
      // The editor and `kortix agents scope --apps` both write the grant
      // through the scope route, so `apps` has to round-trip on it exactly
      // like `connectors` does — no whole-block /config PUT for one list.
      await ctx.step('PUT /agents/bystander/scope {apps} writes the grant and answers with it', async () => {
        const scoped = await world.owner.put('/v1/workspaces/:projectId/agents/:agentName/scope',
          { apps: [appSlug] },
          { params: { projectId: project.id, agentName: 'bystander' } });
        scoped.status(200).body().has('$.apps[0]', appSlug);
        const r = await world.owner.get('/v1/workspaces/:projectId/apps/:appId/agents',
          { params: { projectId: project.id, appId } });
        r.status(200);
        const names = r.json<{ agents: Array<{ agent_name: string }> }>().agents.map((a) => a.agent_name).sort();
        if (JSON.stringify(names) !== JSON.stringify(['bystander', 'reporter'])) {
          throw new Error(`expected [bystander, reporter] after the scope write, got ${JSON.stringify(names)}`);
        }
      });
      await ctx.step('PUT the same route with apps `all` replaces the list with the sentinel', async () => {
        const scoped = await world.owner.put('/v1/workspaces/:projectId/agents/:agentName/scope',
          { apps: 'all' },
          { params: { projectId: project.id, agentName: 'bystander' } });
        scoped.status(200).body().has('$.apps', 'all');
        const r = await world.owner.get('/v1/workspaces/:projectId/apps/:appId/agents',
          { params: { projectId: project.id, appId } });
        r.status(200);
        const row = r.json<{ agents: Array<{ agent_name: string; grant: string }> }>().agents
          .find((a) => a.agent_name === 'bystander');
        if (row?.grant !== 'all') {
          throw new Error(`expected bystander to hold grant "all", got ${JSON.stringify(row)}`);
        }
      });
      await ctx.step('PUT with apps `[]` clears the grant again', async () => {
        const scoped = await world.owner.put('/v1/workspaces/:projectId/agents/:agentName/scope',
          { apps: [] },
          { params: { projectId: project.id, agentName: 'bystander' } });
        scoped.status(200);
        const r = await world.owner.get('/v1/workspaces/:projectId/apps/:appId/agents',
          { params: { projectId: project.id, appId } });
        r.status(200);
        const names = r.json<{ agents: Array<{ agent_name: string }> }>().agents.map((a) => a.agent_name);
        if (JSON.stringify(names) !== JSON.stringify(['reporter'])) {
          throw new Error(`expected exactly [reporter] after clearing, got ${JSON.stringify(names)}`);
        }
      });
    } finally {
      if (appId) {
        await world.owner.del('/v1/workspaces/:projectId/apps/:appId', { params: { projectId: project.id, appId } }).catch(() => {});
      }
      await world.close();
    }
  },
);

// ── AGP-13 — the App gate admits the listed agent, at the App's own host ────
//
// Split from AGP-9 because these steps need the App's PUBLIC hostname. Local
// Apps answer under `*.apps.localhost`; a deployed preview has no DNS for its
// Apps domain and runs the API in direct-edge mode, where `x-kortix-app-host`
// is ignored. `requires: ['appHost']` states that instead of hiding it.
flow(
  'AGP-13',
  {
    domain: 'agent-principals',
    requires: ['database', 'appHost'],
    timeoutMs: 180_000,
    routes: [
      'POST /v1/workspaces/:projectId/apps',
      'PATCH /v1/workspaces/:projectId/apps/:appId/access',
      'GET /v1/workspaces/:projectId/apps/:appId/agents',
      'DELETE /v1/workspaces/:projectId/apps/:appId',
      'POST /v1/workspaces/:projectId/resource-grants',
      'POST /v1/accounts/tokens',
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await governedWorld(ctx);
    const human = await projectMember(team, project.id);
    const appSlug = ctx.fixtures.name('dashboards').toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 50);
    let appId = '';
    let appUrl = '';
    try {
      await ctx.step('enable Apps; create an App restricted to the owner', async () => {
        const created = await world.owner.post('/v1/workspaces/:projectId/apps', { slug: appSlug, name: 'Example Org dashboards' },
          { params: { projectId: project.id } });
        created.status(201);
        appId = created.json<any>().app_id;
        appUrl = created.json<any>().url;
        const restricted = await world.owner.patch('/v1/workspaces/:projectId/apps/:appId/access',
          { mode: 'restricted', member_ids: [ctx.P.OWNER.userId] },
          { params: { projectId: project.id, appId } });
        restricted.status(200).body().has('$.mode', 'restricted');
      });
      await ctx.step('commit `reporter` with apps [the App] and `bystander` without it; the human may run both', async () => {
        await world.writeManifest(manifest({
          reporter: { kortix_permissions: ['project.app.read'], apps: [appSlug] },
          bystander: { kortix_permissions: ['project.app.read'] },
        }));
        await world.grantRun('reporter', human);
        await world.grantRun('bystander', human);
      });
      await ctx.step('GET /apps/:appId/agents lists `reporter` (grant `listed`) and omits `bystander`', async () => {
        const r = await world.owner.get('/v1/workspaces/:projectId/apps/:appId/agents',
          { params: { projectId: project.id, appId } });
        r.status(200);
        const agents = r.json<{ agents: Array<{ agent_name: string; grant: string; path: string }> }>().agents;
        const names = agents.map((a) => a.agent_name);
        if (JSON.stringify(names) !== JSON.stringify(['reporter'])) {
          throw new Error(`expected exactly [reporter], got ${JSON.stringify(agents)}`);
        }
        if (agents[0]!.grant !== 'listed' || !agents[0]!.path.endsWith('#agents.reporter')) {
          throw new Error(`unexpected grant row ${JSON.stringify(agents[0])}`);
        }
      });
      const reporter = await world.mintAgentSession({ agent: 'reporter', launcher: human });
      const bystander = await world.mintAgentSession({ agent: 'bystander', launcher: human });

      // Local Apps are served by the API under `<route-key>.apps.localhost`;
      // the Host header names the App there. A deployed target
      // is requested at its public App URL.
      const host = new URL(appUrl).host;
      const local = new URL(appUrl).hostname.endsWith('.apps.localhost');
      const request = (headers: Record<string, string>) =>
        rawRequest(local ? `${ctx.env.apiUrl.replace(/\/v1$/, '')}/agp-probe` : `${appUrl}/agp-probe`, {
          headers: { accept: 'application/json', ...(local ? { host } : {}), ...headers },
        });
      const admitted = (r: { status: number; body: any; text: string }, who: string) => {
        if (r.status === 401 || r.body?.code === 'app_auth_required') {
          throw new Error(`${who}: refused by the App gate: ${r.status} ${r.text.slice(0, 300)}`);
        }
      };
      const refused = (r: { status: number; body: any; text: string }, who: string) => {
        if (r.status !== 401 || r.body?.code !== 'app_auth_required') {
          throw new Error(`${who}: expected 401 app_auth_required, got ${r.status} ${r.text.slice(0, 300)}`);
        }
      };

      await ctx.step(`an anonymous request to ${host} → 401 app_auth_required`, async () => {
        refused(await request({}), 'anonymous');
      });
      await ctx.step('`reporter` (listed in apps) passes the gate with Authorization: Bearer', async () => {
        admitted(await request({ authorization: `Bearer ${reporter.secret}` }), 'reporter via Authorization');
      });
      await ctx.step('`reporter` passes the gate with X-Kortix-App-Authorization: Bearer', async () => {
        admitted(await request({ 'x-kortix-app-authorization': `Bearer ${reporter.secret}` }), 'reporter via X-Kortix-App-Authorization');
      });
      await ctx.step('`bystander` (not listed) → 401 app_auth_required through either header', async () => {
        refused(await request({ authorization: `Bearer ${bystander.secret}` }), 'bystander via Authorization');
        refused(await request({ 'x-kortix-app-authorization': `Bearer ${bystander.secret}` }), 'bystander via X-Kortix-App-Authorization');
      });
    } finally {
      if (appId) {
        await world.owner.del('/v1/workspaces/:projectId/apps/:appId', { params: { projectId: project.id, appId } }).catch(() => {});
      }
      await world.close();
    }
  },
);

// ── AGP-10 — merging agents/triggers needs what the direct route needs ───────
flow(
  'AGP-10',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 300_000,
    routes: [
      'POST /v1/accounts/tokens',
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'GET /v1/git/:project/info/refs',
      'POST /v1/git/:project/git-upload-pack',
      'POST /v1/git/:project/git-receive-pack',
      'POST /v1/workspaces/:projectId/change-requests',
      'POST /v1/workspaces/:projectId/change-requests/:crId/merge',
      'POST /v1/workspaces/:projectId/change-requests/:crId/close',
      'GET /v1/workspaces/:projectId/change-requests/:crId',
      'POST /v1/workspaces/:projectId/secrets',
      'POST /v1/workspaces/:projectId/secrets/:identifier/grant',
      'GET /v1/workspaces/:projectId/agents/:agentName/config',
      'POST /v1/workspaces/:projectId/approvals/:executionId',
      'PUT /v1/connectors/projects/:projectId/connectors/:slug/policies',
    ],
  },
  async (ctx) => {
    const { mkdtemp, rm, readFile, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { project, world } = await governedWorld(ctx);
    const work = await mkdtemp(join(tmpdir(), 'ke2e-agp10-'));
    let server: import('node:http').Server | null = null;
    const base = { kortix_permissions: ['project.read', 'project.write', 'project.gitops.read', 'project.gitops.push', 'project.gitops.merge', 'project.agent.write', 'project.trigger.create'] };
    const pushOnly = { kortix_permissions: ['project.read', 'project.write', 'project.gitops.read', 'project.gitops.push'] };
    const mergeOnly = { kortix_permissions: ['project.read', 'project.write', 'project.gitops.read', 'project.gitops.push', 'project.gitops.merge', 'project.gitops.ref.any'] };
    // Every permission a default-branch push asks for, but not everything a grant can confer.
    const pushAll = { kortix_permissions: ['project.read', 'project.write', 'project.gitops.read', 'project.gitops.push', 'project.gitops.ref.any', 'project.agent.write', 'project.trigger.read', 'project.trigger.create', 'project.trigger.update', 'project.trigger.delete', 'project.connector.write', 'project.app.write', 'project.skill.write', 'project.command.write', 'project.sandbox.write', 'project.secret.write', 'project.settings.write', 'project.customize.write'] };
    const agents = (courierSecrets: string[]) => ({
      builder: { kortix_permissions: [...base.kortix_permissions] },
      drafter: { kortix_permissions: [...pushOnly.kortix_permissions] },
      merger: { kortix_permissions: [...mergeOnly.kortix_permissions] },
      pusher: { kortix_permissions: [...pushAll.kortix_permissions] },
      keeper: { kortix_permissions: ['project.read', 'project.agent.write', 'project.secret.read'], secrets: ['AGP_KEEP'] },
      courier: { kortix_permissions: ['project.read'], secrets: courierSecrets },
    });
    try {
      await ctx.step('commit `builder`, which may push its branch and merge its own change requests', async () => {
        await world.localRepoPath();
        await world.writeManifest(manifest(agents([])));
      });
      // Shared with the project: `merger`'s session token reads its requests,
      // so a merge by `merger` reaches the permission checks.
      const run = await world.mintAgentSession({ agent: 'builder', launcher: ctx.P.OWNER, visibility: 'project' });
      const drafter = await world.mintAgentSession({ agent: 'drafter', launcher: ctx.P.OWNER });
      const merger = await world.mintAgentSession({ agent: 'merger', launcher: ctx.P.OWNER });
      // A private session: `merger` may not read its requests.
      const hidden = await world.mintAgentSession({ agent: 'builder', launcher: ctx.P.OWNER });
      const pusher = await world.mintAgentSession({ agent: 'pusher', launcher: ctx.P.OWNER });
      const keeper = await world.mintAgentSession({ agent: 'keeper', launcher: ctx.P.OWNER });
      // The secret-grant route commits the manifest itself, so it runs while the
      // project still points at its local repository (the HTTP fixture below has
      // no write credential for the API).
      const secretsPath = '/v1/workspaces/:projectId/secrets';
      const grantPath = '/v1/workspaces/:projectId/secrets/:identifier/grant';
      await ctx.step('the owner creates secrets AGP_KEEP and AGP_OTHER', async () => {
        for (const name of ['AGP_KEEP', 'AGP_OTHER']) {
          (await world.owner.post(secretsPath, { name, value: `${name.toLowerCase()}-value` }, { params: { projectId: project.id } }))
            .status(200).body().has('$.identifier', name);
        }
      });
      await ctx.step('`keeper` (secrets [AGP_KEEP]) granting itself AGP_OTHER → 403 agent_grant_escalation', async () => {
        const r = await keeper.client.post(grantPath, { agent: 'keeper' }, { params: { projectId: project.id, identifier: 'AGP_OTHER' } });
        r.status(403).body().has('$.code', 'agent_grant_escalation');
      });
      const kortixRules = async (policies: { match: string; action: string }[]) =>
        (await world.owner.put('/v1/connectors/projects/:projectId/connectors/:slug/policies', { policies },
          { params: { projectId: project.id, slug: 'kortix' }, timeoutMs: 60_000 })).status(200);
      await ctx.step('`keeper` granting `courier` AGP_KEEP configures another agent: refused by default → 403 agent_boundary', async () => {
        const r = await keeper.client.post(grantPath, { agent: 'courier' }, { params: { projectId: project.id, identifier: 'AGP_KEEP' } });
        r.status(403).body().has('$.code', 'agent_boundary');
      });
      await ctx.step('a person sets `@agents.courier: require_approval` on the Kortix connector; `keeper` granting `courier` AGP_KEEP, which it holds → 202 pending_approval; the owner approves and the grant is written', async () => {
        await kortixRules([{ match: '@agents.courier', action: 'require_approval' }]);
        const r = await keeper.client.post(grantPath, { agent: 'courier' }, { params: { projectId: project.id, identifier: 'AGP_KEEP' } });
        r.status(202).body().has('$.status', 'pending_approval').has('$.operation', 'secrets.grant');
        const executionId = r.json<{ execution_id: string }>().execution_id;
        (await world.owner.post('/v1/workspaces/:projectId/approvals/:executionId', { decision: 'approve' }, { params: { projectId: project.id, executionId } })).status([200, 201]);
        const courierSecrets = async () => {
          const config = await world.owner.get('/v1/workspaces/:projectId/agents/:agentName/config', { params: { projectId: project.id, agentName: 'courier' } });
          config.status(200);
          return JSON.stringify(config.json<any>().block?.secrets ?? []);
        };
        await waitFor(courierSecrets, { until: (s) => s.includes('AGP_KEEP'), timeoutMs: 60_000, intervalMs: 1_000, description: "courier's committed grant carries AGP_KEEP" });
        // The route re-serialized kortix.yaml; restore the layout the edits below match.
        await world.writeManifest(manifest(agents(['AGP_KEEP'])));
        await kortixRules([]);
      });
      server = await serveFixtureRepoLocally(ctx, world.db, project.id, 'AGP-10');
      const remote = `${ctx.env.apiUrl.replace(/\/v1$/, '')}/v1/git/${project.id}`;
      const auth = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Bearer ${run.secret}` };
      const agentGit = (args: string[]) => git(args, { cwd: work, env: auth });
      const commitAndPush = async (message: string) => {
        await agentGit(['add', '-A']);
        await agentGit(['-c', 'user.name=builder', '-c', 'user.email=builder@example.test', 'commit', '-m', message]);
        await agentGit(['push', 'origin', `HEAD:refs/heads/${run.sessionId}`]);
      };
      const crPath = '/v1/workspaces/:projectId/change-requests';
      const openCr = async (title: string) => {
        const r = await run.client.post(crPath, { title, head_ref: run.sessionId }, { params: { projectId: project.id } });
        r.status(201);
        return String(r.json<any>().cr_id);
      };
      const mergeAs = (client: typeof run.client, crId: string) =>
        client.post(`${crPath}/:crId/merge`, { message: 'merge' }, { params: { projectId: project.id, crId } });
      const mainSha = async () => (await agentGit(['ls-remote', 'origin', 'refs/heads/main'])).split(/\s/)[0]!;

      await ctx.step('the agent clones through the Git proxy and pushes a README change to its own branch', async () => {
        await agentGit(['clone', remote, '.']);
        await writeFile(join(work, 'README.md'), '# example-org\n\nagent note\n');
        await commitAndPush('docs: agent note');
      });
      await ctx.step('control: a CR that does not touch agents or triggers is merged by the agent (200)', async () => {
        const crId = await openCr('Agent note');
        const r = await mergeAs(run.client, crId);
        r.status(200).body().has('$.change_request.status', 'merged');
        await agentGit(['pull', '--ff-only', 'origin', 'main']);
      });

      await ctx.step('a CR granting `merger` project.trigger.create, which builder holds: it configures another agent, so builder\'s merge → 403 agent_boundary and main does not move; the owner merges it (200) and main carries the change', async () => {
        const manifestPath = join(work, 'kortix.yaml');
        const current = await readFile(manifestPath, 'utf8');
        await writeFile(manifestPath, current.replace(/(merger:\n {4}kortix_permissions: \[[^\]]*)\]/, '$1,"project.trigger.create"]'));
        if ((await readFile(manifestPath, 'utf8')) === current) throw new Error('manifest edit did not apply');
        await commitAndPush('agents: let merger create triggers');
        const crId = await openCr('Merger creates triggers');
        const before = await mainSha();
        (await mergeAs(run.client, crId)).status(403).body().has('$.code', 'agent_boundary').has('$.decision', 'block');
        if ((await mainSha()) !== before) throw new Error('a refused merge moved main');
        const r = await mergeAs(world.owner, crId);
        r.status(200).body().has('$.change_request.status', 'merged');
        await agentGit(['pull', '--ff-only', 'origin', 'main']);
        if (!/merger:\n {4}kortix_permissions: \[[^\]]*"project\.trigger\.create"\]/.test(await readFile(manifestPath, 'utf8'))) {
          throw new Error('main lacks the merged manifest change');
        }
      });
      await ctx.step('a CR that only adds a trigger: the agent merges it (200); main carries the trigger', async () => {
        const manifestPath = join(work, 'kortix.yaml');
        const current = await readFile(manifestPath, 'utf8');
        await writeFile(manifestPath, `${current.trimEnd()}\ntriggers:\n  - slug: agp-hourly\n    type: cron\n    cron: "0 * * * *"\n    prompt: tidy up\n    agent: builder\n`);
        await commitAndPush('triggers: add hourly');
        const crId = await openCr('Add hourly trigger');
        const r = await mergeAs(run.client, crId);
        r.status(200).body().has('$.change_request.status', 'merged');
        await agentGit(['pull', '--ff-only', 'origin', 'main']);
        if (!(await readFile(manifestPath, 'utf8')).includes('agp-hourly')) throw new Error('main lacks the merged trigger');
      });
      // From here on every CR from builder's branch is refused, so its commits stay unmerged.
      await ctx.step('an agent grants only what it holds: builder cannot merge a CR granting itself project.secret.write, which it lacks → 403 agent_grant_escalation; main unchanged', async () => {
        const manifestPath = join(work, 'kortix.yaml');
        const current = await readFile(manifestPath, 'utf8');
        const widened = current.replace(/(builder:\n {4}kortix_permissions: \[[^\]]*)\]/, '$1,"project.secret.write"]');
        if (widened === current) throw new Error('manifest edit did not apply');
        await writeFile(manifestPath, widened);
        await commitAndPush('agents: let builder write secrets');
        const crId = await openCr('Builder writes secrets');
        const before = await mainSha();
        const r = await mergeAs(run.client, crId);
        r.status(403).body().has('$.code', 'agent_grant_escalation');
        if ((await mainSha()) !== before) throw new Error('a refused merge moved main');
        (await world.owner.post(`${crPath}/:crId/close`, {}, { params: { projectId: project.id, crId } })).status(200);
      });
      // `all` also gives builder project.config.automerge, which only a merger
      // who holds it may grant (projects/agents/automerge-grant.ts); that check
      // runs before the grant ceiling.
      await ctx.step('builder cannot merge a CR making itself `all`: it would newly hold project.config.automerge → 403 agent_scope_insufficient (project.config.automerge); main unchanged', async () => {
        const manifestPath = join(work, 'kortix.yaml');
        const current = await readFile(manifestPath, 'utf8');
        const widened = current.replace(/builder:\n {4}kortix_permissions: \[[^\]]*\]/, 'builder:\n    kortix_permissions: "all"');
        if (widened === current) throw new Error('manifest edit did not apply');
        await writeFile(manifestPath, widened);
        await commitAndPush('agents: make builder all');
        const crId = await openCr('Make builder all');
        const before = await mainSha();
        assertDenial(await mergeAs(run.client, crId), 'agent_scope_insufficient', 'project.config.automerge');
        if ((await mainSha()) !== before) throw new Error('a refused merge moved main');
        (await world.owner.post(`${crPath}/:crId/close`, {}, { params: { projectId: project.id, crId } })).status(200);
      });
      await ctx.step('an agent without project.gitops.merge cannot merge a CR widening itself: 403 agent_scope_insufficient; main unchanged', async () => {
        const manifestPath = join(work, 'kortix.yaml');
        const current = await readFile(manifestPath, 'utf8');
        await writeFile(manifestPath, current.replace('"project.gitops.push"]', '"project.gitops.push","project.gitops.merge"]'));
        if ((await readFile(manifestPath, 'utf8')) === current) throw new Error('manifest edit did not apply');
        await commitAndPush('agents: widen drafter');
        const crId = await openCr('Widen drafter');
        const before = await mainSha();
        assertDenial(await mergeAs(drafter.client, crId), 'agent_scope_insufficient', 'project.gitops.merge');
        if ((await mainSha()) !== before) throw new Error('a refused merge moved main');
        (await world.owner.post(`${crPath}/:crId/close`, {}, { params: { projectId: project.id, crId } })).status(200);
      });
      await ctx.step('merge without project.agent.write: `merger` cannot merge a CR making itself `all` → 403 agent_scope_insufficient (project.agent.write); main unchanged', async () => {
        const manifestPath = join(work, 'kortix.yaml');
        const current = await readFile(manifestPath, 'utf8');
        const widened = current.replace(/merger:\n {4}kortix_permissions: \[[^\]]*\]/, 'merger:\n    kortix_permissions: "all"');
        if (widened === current) throw new Error('manifest edit did not apply');
        await writeFile(manifestPath, widened);
        await commitAndPush('agents: make merger all');
        const crId = await openCr('Make merger all');
        const before = await mainSha();
        assertDenial(await mergeAs(merger.client, crId), 'agent_scope_insufficient', 'project.agent.write');
        if ((await mainSha()) !== before) throw new Error('a refused merge moved main');
        (await world.owner.post(`${crPath}/:crId/close`, {}, { params: { projectId: project.id, crId } })).status(200);
      });
      await ctx.step('a request of a private session: `merger`, which may merge but may not read it, gets 404; main unchanged', async () => {
        const hiddenAuth = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Bearer ${hidden.secret}` };
        await git(['push', 'origin', `HEAD:refs/heads/${hidden.sessionId}`], { cwd: work, env: hiddenAuth });
        const opened = await hidden.client.post(crPath, { title: 'Private change', head_ref: hidden.sessionId }, { params: { projectId: project.id } });
        opened.status(201);
        const crId = String(opened.json<any>().cr_id);
        const before = await mainSha();
        (await mergeAs(merger.client, crId)).status(404).body().has('$.error', 'Change request not found');
        if ((await mainSha()) !== before) throw new Error('a refused merge moved main');
        (await world.owner.post(`${crPath}/:crId/close`, {}, { params: { projectId: project.id, crId } })).status(200);
      });
      await ctx.step('ref.any without the manifest-write permissions: `merger` pushing straight to main is refused; main unchanged', async () => {
        const mergerAuth = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Bearer ${merger.secret}` };
        const before = await mainSha();
        let pushed = false;
        try {
          await git(['push', 'origin', 'HEAD:refs/heads/main'], { cwd: work, env: mergerAuth });
          pushed = true;
        } catch (err) {
          if (!/skips change-request review/.test(String((err as Error).message))) throw err;
        }
        if (pushed) throw new Error('merger pushed straight to main without the manifest-write permissions');
        if ((await mainSha()) !== before) throw new Error('a refused push moved main');
      });
      await ctx.step('ref.any and every manifest-write permission, but not every grant: `pusher` pushing straight to main is refused; main unchanged', async () => {
        const pusherAuth = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Bearer ${pusher.secret}` };
        const before = await mainSha();
        let pushed = false;
        try {
          await git(['push', 'origin', 'HEAD:refs/heads/main'], { cwd: work, env: pusherAuth });
          pushed = true;
        } catch (err) {
          if (!/grants only what it holds/.test(String((err as Error).message))) throw err;
        }
        if (pushed) throw new Error('pusher landed a manifest on main without the grant review');
        if ((await mainSha()) !== before) throw new Error('a refused push moved main');
      });

    } finally {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      await rm(work, { recursive: true, force: true });
      await world.close();
    }
  },
);

// ── AGP-11 — audit names the agent, on_behalf_of, and the initiator ───────────
flow(
  'AGP-11',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      'POST /v1/workspaces/:projectId/resource-grants',
      'POST /v1/accounts/tokens',
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'GET /v1/workspaces/:projectId/files',
      'GET /v1/accounts/:accountId/audit',
      'PATCH /v1/accounts/:accountId/iam/session-oversight',
      'GET /v1/git/:project/info/refs',
      'POST /v1/git/:project/git-upload-pack',
      'POST /v1/git/:project/git-receive-pack',
    ],
  },
  async (ctx) => {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { team, project, world } = await governedWorld(ctx, { enterprise: true });
    const human = await projectMember(team, project.id);
    const work = await mkdtemp(join(tmpdir(), 'ke2e-agp11-'));
    let server: import('node:http').Server | null = null;
    try {
      await ctx.step('commit `reader` [project.file.read] and `shipper` [gitops read+push]; the human may run both', async () => {
        await world.localRepoPath();
        await world.writeManifest(manifest({
          reader: { kortix_permissions: ['project.file.read'] },
          shipper: { kortix_permissions: ['project.gitops.read', 'project.gitops.push'] },
        }));
        await world.grantRun('reader', human);
        await world.grantRun('shipper', human);
      });
      const auditedFiles = async (s: AgentSession, label: string) => {
        const correlationId = ctx.fixtures.name(`agp11-${label}`);
        const r = await s.client.get('/v1/workspaces/:projectId/files', {
          params: { projectId: project.id },
          headers: { 'x-correlation-id': correlationId },
        });
        r.status(200);
        let events: Array<Record<string, any>> = [];
        await eventually(`audit event for ${label}`, async () => {
          const page = await world.owner.get('/v1/accounts/:accountId/audit', {
            params: { accountId: team.id },
            query: { project_id: project.id, correlation_id: correlationId },
          });
          events = page.statusCode === 200 ? page.json<{ events: Array<Record<string, any>> }>().events : [];
          return { ok: events.length > 0, detail: `${page.statusCode} ${page.text().slice(0, 200)}` };
        });
        const event = events.find((e) => e.actor_type === 'agent');
        if (!event) throw new Error(`${label}: no agent-attributed event: ${JSON.stringify(events).slice(0, 800)}`);
        return event;
      };

      await ctx.step("a human's private run: actor agent `reader`, on_behalf_of the human, initiator human", async () => {
        const run = await world.mintAgentSession({ agent: 'reader', launcher: human });
        const e = await auditedFiles(run, 'human');
        const expected = { agent_name: 'reader', on_behalf_of_user_id: human.userId, initiator_actor_type: 'human', initiator_actor_id: human.userId };
        for (const [key, value] of Object.entries(expected)) {
          if (e[key] !== value) throw new Error(`human run: ${key} = ${JSON.stringify(e[key])}, expected ${value}: ${JSON.stringify(e).slice(0, 800)}`);
        }
      });

      await ctx.step('a trigger run: actor agent `reader`, initiator trigger, and no human anywhere on the event', async () => {
        const run = await world.mintAgentSession({ agent: 'reader', launcher: null });
        const e = await auditedFiles(run, 'trigger');
        if (e.agent_name !== 'reader' || e.initiator_actor_type !== 'trigger' || e.on_behalf_of_user_id !== null) {
          throw new Error(`trigger run envelope: ${JSON.stringify(e).slice(0, 800)}`);
        }
        const humans = [ctx.P.OWNER.userId, human.userId];
        for (const key of ['actor_user_id', 'initiator_actor_id', 'on_behalf_of_user_id']) {
          if (humans.includes(e[key])) throw new Error(`trigger run names a human in ${key}: ${e[key]}`);
        }
      });

      await ctx.step("the human's `shipper` run clones and pushes its branch through the Git proxy: git.clone + git.push name the agent, on_behalf_of, and the ref's old → new sha", async () => {
        const run = await world.mintAgentSession({ agent: 'shipper', launcher: human });
        server = await serveFixtureRepoLocally(ctx, world.db, project.id, 'AGP-11');
        const remote = `${ctx.env.apiUrl.replace(/\/v1$/, '')}/v1/git/${project.id}`;
        const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Bearer ${run.secret}` };
        const agentGit = (args: string[]) => git(args, { cwd: work, env });
        await agentGit(['clone', remote, '.']);
        await writeFile(join(work, 'NOTES.md'), 'agent audit note\n');
        await agentGit(['add', '-A']);
        await agentGit(['-c', 'user.name=shipper', '-c', 'user.email=shipper@example.test', 'commit', '-m', 'docs: audit note']);
        await agentGit(['push', 'origin', `HEAD:refs/heads/${run.sessionId}`]);
        const pushed = (await agentGit(['rev-parse', 'HEAD'])).trim();

        let events: Array<Record<string, any>> = [];
        await eventually('git audit rows for the shipper run', async () => {
          const page = await world.owner.get('/v1/accounts/:accountId/audit', {
            params: { accountId: team.id },
            query: { project_id: project.id, session_id: run.sessionId, action: 'git' },
          });
          events = page.statusCode === 200 ? page.json<{ events: Array<Record<string, any>> }>().events : [];
          const actions = new Set(events.map((e) => e.action));
          return { ok: actions.has('git.clone') && actions.has('git.push'), detail: `${page.statusCode} ${[...actions].join(',')}` };
        });
        for (const action of ['git.clone', 'git.push']) {
          const e = events.find((row) => row.action === action)!;
          const expected = {
            actor_type: 'agent', agent_name: 'shipper', on_behalf_of_user_id: human.userId,
            initiator_actor_type: 'human', initiator_actor_id: human.userId, outcome: 'success',
            resource_type: 'git_repository',
          };
          for (const [key, value] of Object.entries(expected)) {
            if (e[key] !== value) throw new Error(`${action}: ${key} = ${JSON.stringify(e[key])}, expected ${value}: ${JSON.stringify(e).slice(0, 800)}`);
          }
        }
        // The run is the human's private session: without session oversight the owner reads
        // who did what, never the row's metadata (the refs).
        const push = events.find((row) => row.action === 'git.push')!;
        if (JSON.stringify(push.metadata) !== '{}') throw new Error(`git.push metadata of a private run is shown without session oversight: ${JSON.stringify(push.metadata).slice(0, 600)}`);
        const oversight = (enabled: boolean) =>
          world.owner.patch('/v1/accounts/:accountId/iam/session-oversight', { enabled }, { params: { accountId: team.id } });
        (await oversight(true)).status(200);
        try {
          await eventually('the git.push refs with session oversight on', async () => {
            const page = await world.owner.get('/v1/accounts/:accountId/audit', {
              params: { accountId: team.id },
              query: { project_id: project.id, session_id: run.sessionId, action: 'git.push' },
            });
            const row = page.statusCode === 200 ? page.json<{ events: Array<Record<string, any>> }>().events.find((e) => e.action === 'git.push') : undefined;
            const ref = (row?.metadata?.refs ?? []).find((r: any) => r.ref === `refs/heads/${run.sessionId}`);
            const ok = !!ref && ref.kind === 'create' && ref.new_sha === pushed && /^0+$/.test(ref.old_sha);
            return { ok, detail: `git.push refs do not record the branch create → ${pushed}: ${JSON.stringify(row?.metadata ?? null).slice(0, 600)}` };
          });
        } finally {
          (await oversight(false)).status(200);
        }
      });
    } finally {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      await rm(work, { recursive: true, force: true });
      await world.close();
    }
  },
);

// ── AGP-12 — every denial carries `code` and `action`; the CLI hint follows the code ──
flow(
  'AGP-12',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 240_000,
    routes: [
      'POST /v1/workspaces/:projectId/resource-grants',
      'POST /v1/accounts/tokens',
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'POST /v1/accounts/:accountId/iam/assignments',
      'GET /v1/workspaces/:projectId/files',
      'GET /v1/workspaces/:projectId/secrets',
      'POST /v1/workspaces/:projectId/sessions',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await governedWorld(ctx);
    const human = await projectMember(team, project.id);
    const admin = await team.addMember('admin');
    const sandbox = new CliSandbox('agp12');
    try {
      await world.fund();
      await ctx.step('commit `scoped` (files, sessions) and `capped` (files, secrets); the human may run `scoped` only', async () => {
        await world.writeManifest(manifest({
          scoped: { kortix_permissions: ['project.file.read', 'project.session.start', 'project.agent.read'] },
          capped: { kortix_permissions: ['project.file.read', 'project.secret.read'] },
        }));
        await world.grantRun('scoped', human);
      });
      const scoped = await world.mintAgentSession({ agent: 'scoped', launcher: human });
      const capped = await world.mintAgentSession({ agent: 'capped', launcher: ctx.P.OWNER });
      await bindCeiling(ctx, world, admin, 'capped', 'member');

      await ctx.step('project_role_insufficient: the human JWT reading files → 403 {code, action: project.file.read}', async () => {
        assertDenial(await ctx.client.as(human).get('/v1/workspaces/:projectId/files', { params: { projectId: project.id } }),
          'project_role_insufficient', 'project.file.read');
      });
      await ctx.step('agent_scope_insufficient: `scoped` reading secrets → 403 {code, action: project.secret.read} with the ask for that permission', async () => {
        const refused = await secretsOf(scoped, project.id);
        assertDenial(refused, 'agent_scope_insufficient', 'project.secret.read');
        refused.body()
          .has('$.request_access.resource_type', 'permission')
          .has('$.request_access.resource_id', 'project.secret.read')
          .has('$.ask', 'kortix access ask permission project.secret.read --reason "<why>"');
      });
      await ctx.step('agent_ceiling_insufficient: `capped` reading files under a `member` ceiling → 403 {code, action}', async () => {
        await eventually('ceiling denial', async () => {
          const r = await filesOf(capped, project.id);
          return { ok: r.statusCode === 403, detail: `${r.statusCode} ${r.text().slice(0, 200)}` };
        });
        assertDenial(await filesOf(capped, project.id), 'agent_ceiling_insufficient', 'project.file.read');
      });
      await ctx.step('agent_not_accessible: `scoped` starting `capped` for a human who may not run it → 403 {code, action}', async () => {
        const r = await scoped.client.post('/v1/workspaces/:projectId/sessions', { agent_name: 'capped' },
          { params: { projectId: project.id } });
        assertDenial(r, 'agent_not_accessible');
        if (typeof r.json<any>().action !== 'string' || !r.json<any>().action) throw new Error(`no action: ${r.text()}`);
      });

      await ctx.step('real CLI, scope denial: `kortix secrets ls` fails and the fix line is the exact ask the server sent', async () => {
        const r = await sandbox.run(['secrets', 'ls'], { env: cliEnv(ctx, scoped, project.id) });
        if (r.exitCode === 0) throw new Error(`secrets ls succeeded: ${r.all.slice(0, 400)}`);
        if (!r.stderr.includes('fix       ask for it: kortix access ask permission project.secret.read --reason "<why>"')) {
          throw new Error(`scope hint missing: ${r.all.slice(0, 800)}`);
        }
      });
      await ctx.step('real CLI, ceiling denial: `kortix files ls` fails and the hint asks an admin, not the manifest', async () => {
        const r = await sandbox.run(['files', 'ls'], { env: cliEnv(ctx, capped, project.id) });
        if (r.exitCode === 0) throw new Error(`files ls succeeded: ${r.all.slice(0, 400)}`);
        if (!/ask an admin/i.test(r.stderr) || !r.stderr.includes('capped') || r.stderr.includes('kortix_permissions')) {
          throw new Error(`ceiling hint wrong: ${r.all.slice(0, 800)}`);
        }
      });
    } finally {
      sandbox.dispose();
      await world.close();
    }
  },
);

// ── AGP-14 — a trigger with no agent fires as the MANIFEST default, not the mirror ──
// KRTX-1720. The fire route asked about `projects.metadata.default_agent`, a read
// mirror that lags a git push, while session creation runs the manifest's
// `default_agent`. A stale mirror refused a member allowed to run the real
// default, and admitted a member allowed to run only the stale name.
flow(
  'AGP-14',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 240_000,
    routes: ['POST /v1/workspaces/:projectId/triggers/:slug/fire'],
  },
  async (ctx) => {
    const { team, project, world } = await governedWorld(ctx);
    const nightlyRunner = await projectMember(team, project.id);
    const decoyRunner = await projectMember(team, project.id);
    const permissions = JSON.stringify(['project.file.read', 'project.session.read']);
    try {
      await world.fund();
      const { randomUUID } = await import('node:crypto');
      // Pinned to a minted run, so an accepted fire queues a prompt (202)
      // without a sandbox; the local profile provisions none.
      const pinnedSessionId = randomUUID();
      let run!: AgentSession;
      await ctx.step('commit default_agent `nightly` and a trigger that names no agent, pinned to a run of it', async () => {
        await world.writeManifest(
          'project:\n  name: example-org-agp\ndefault_agent: nightly\nagents:\n  kortix: {}\n'
            + `  nightly:\n    kortix_permissions: ${permissions}\n`
            + `  decoy:\n    kortix_permissions: ${permissions}\n`
            + 'triggers:\n  - slug: agp-default\n    type: cron\n    cron: "0 9 * * *"\n    prompt: summarize open work\n'
            + `    session_mode: pinned\n    session_id: ${pinnedSessionId}\n`,
        );
        run = await world.mintAgentSession({ agent: 'nightly', launcher: null, sessionId: pinnedSessionId });
        await world.grantRun('nightly', nightlyRunner);
        await world.grantRun('decoy', decoyRunner);
      });

      // The mirror lags a git push; make it name the other agent before each fire.
      const staleMirror = () =>
        world.db.query(
          `UPDATE kortix.projects SET metadata = coalesce(metadata, '{}'::jsonb) || '{"default_agent":"decoy"}'::jsonb
            WHERE project_id = $1`,
          [project.id],
        );
      const fire = (who: Principal) =>
        ctx.client.as(who).post('/v1/workspaces/:projectId/triggers/:slug/fire', {},
          { params: { projectId: project.id, slug: 'agp-default' } });

      const queued = async () =>
        (await world.db.query(
          "SELECT command_id FROM kortix.session_lifecycle_commands WHERE session_id = $1 AND source LIKE 'trigger:%'",
          [run.sessionId],
        )).rows.length;

      await ctx.step('a member allowed to run the manifest default fires it → 202, one prompt queued', async () => {
        await staleMirror();
        (await fire(nightlyRunner)).status(202).body().has('$.session_id', run.sessionId);
        if ((await queued()) !== 1) throw new Error(`expected 1 queued trigger prompt, got ${await queued()}`);
      });

      await ctx.step('a member allowed to run only the stale mirror name → 403 agent_not_accessible, nothing queued', async () => {
        await staleMirror();
        assertDenial(await fire(decoyRunner), 'agent_not_accessible');
        if ((await queued()) !== 1) throw new Error(`a denied fire queued a prompt: ${await queued()} rows`);
      });
    } finally {
      await world.close();
    }
  },
);

// ── AGP-15 — an agent token reads what it may message, and a refusal names why ──
// Feedback: `sessions message` reached a sibling session while `sessions info`
// of the same id answered "not found". One rule now: a session token reads the
// sessions it may message (the `peer-messages` rule), never owns them, and a
// refusal of a session its person may see is a 403 that says why.
flow(
  'AGP-15',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      'GET /v1/workspaces/:projectId/sessions/:sessionId',
      'GET /v1/workspaces/:projectId/sessions/:sessionId/reachable',
      'POST /v1/workspaces/:projectId/sessions/:sessionId/prompts',
      'PATCH /v1/accounts/:accountId/iam/session-oversight',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await governedWorld(ctx);
    const sandbox = new CliSandbox('agp15');
    try {
      await ctx.step('commit `worker` (session read + start) and `reader` (session read only)', async () => {
        await world.writeManifest(manifest({
          worker: { kortix_permissions: ['project.session.read', 'project.session.start'] },
          reader: { kortix_permissions: ['project.session.read'] },
        }));
      });
      const lead = await world.mintAgentSession({ agent: 'worker', launcher: ctx.P.OWNER });
      const spawned = { spawned_by_session: lead.sessionId };
      const child = await world.mintAgentSession({ agent: 'worker', launcher: ctx.P.OWNER, metadata: spawned });
      const sibling = await world.mintAgentSession({ agent: 'worker', launcher: ctx.P.OWNER, metadata: spawned });
      const readerChild = await world.mintAgentSession({ agent: 'reader', launcher: ctx.P.OWNER, metadata: spawned });
      const triggerRun = await world.mintAgentSession({ agent: 'worker', launcher: null, metadata: { source: 'trigger:agp-fixture' } });
      const other = await team.addMember('member');
      const othersPrivate = await insertSession(world, other.userId!, 'private');
      const read = (as: AgentSession, sessionId: string) =>
        as.client.get('/v1/workspaces/:projectId/sessions/:sessionId', { params: { projectId: project.id, sessionId } });
      const env = (as: AgentSession) => ({ ...cliEnv(ctx, as, project.id), KORTIX_SESSION_ID: as.sessionId });

      await ctx.step('the child reads itself and the lead that started it; the lead reads its child (200)', async () => {
        (await read(child, child.sessionId)).status(200).body().has('$.session_id', child.sessionId);
        (await read(child, lead.sessionId)).status(200).body().has('$.session_id', lead.sessionId);
        (await read(lead, child.sessionId)).status(200).body().has('$.session_id', child.sessionId);
      });
      await ctx.step('the child may message its private sibling (reachable, can_receive) and so reads it (200)', async () => {
        const reach = await child.client.get('/v1/workspaces/:projectId/sessions/:sessionId/reachable',
          { params: { projectId: project.id, sessionId: child.sessionId }, query: { scope: 'project' } });
        reach.status(200);
        const row = reach.json<{ agents: Array<{ session_id: string; can_receive: boolean }> }>().agents
          .find((a) => a.session_id === sibling.sessionId);
        if (!row?.can_receive) throw new Error(`sibling not messageable: ${reach.text().slice(0, 400)}`);
        (await read(child, sibling.sessionId)).status(200).body().has('$.session_id', sibling.sessionId);
      });
      await ctx.step("a private trigger run its person reads only with a manager's standing stays closed: 403 naming that standing", async () => {
        const r = await read(child, triggerRun.sessionId);
        r.status(403).body().has('$.code', 'session_not_readable_by_agent');
        if (!r.json<{ error: string }>().error.includes("manager's standing")) throw new Error(`reason: ${r.text().slice(0, 400)}`);
      });
      await ctx.step("another end user's backend session of the same person stays 404, though the person may prompt it", async () => {
        const backend = await insertSession(world, ctx.P.OWNER.userId!, 'private');
        await world.db.query(`UPDATE kortix.project_sessions SET origin = 'backend' WHERE session_id = $1`, [backend]);
        (await read(child, backend)).status(404);
      });
      await ctx.step('a read is not a prompt: the child prompting its sibling directly answers 403 session_read_only', async () => {
        const r = await child.client.post('/v1/workspaces/:projectId/sessions/:sessionId/prompts',
          { client_message_id: `agp15-${sibling.sessionId.slice(0, 8)}`, parts: [{ type: 'text', text: 'Do not run.' }] },
          { params: { projectId: project.id, sessionId: sibling.sessionId } });
        r.status(403).body().has('$.code', 'session_read_only');
      });
      await ctx.step('`reader` may not message, so it may not read the sibling: 403 session_not_readable_by_agent naming workspace.session.start', async () => {
        const r = await read(readerChild, sibling.sessionId);
        r.status(403).body().has('$.code', 'session_not_readable_by_agent');
        const error = r.json<{ error: string }>().error;
        if (!error.includes('workspace.session.start') || !error.includes(sibling.sessionId.slice(0, 8))) {
          throw new Error(`reason missing: ${error}`);
        }
        (await read(readerChild, lead.sessionId)).status(200);
      });
      await ctx.step("another member's private session, which the person may not see, stays 404", async () => {
        (await read(child, othersPrivate)).status(404);
      });
      await ctx.step("with account session oversight on, the owner opens that session, and the owner's agent token still answers 404", async () => {
        (await world.owner.patch('/v1/accounts/:accountId/iam/session-oversight', { enabled: true }, { params: { accountId: team.id } }))
          .status(200).body().has('$.enabled', true);
        (await world.owner.get('/v1/workspaces/:projectId/sessions/:sessionId', { params: { projectId: project.id, sessionId: othersPrivate } })).status(200);
        (await read(child, othersPrivate)).status(404);
        (await world.owner.patch('/v1/accounts/:accountId/iam/session-oversight', { enabled: false }, { params: { accountId: team.id } })).status(200);
      });
      await ctx.step('real CLI: `kortix sessions info <sibling>` from the child exits 0 and names the sibling', async () => {
        const r = await sandbox.run(['sessions', 'info', sibling.sessionId, '--json'], { env: env(child) });
        if (r.exitCode !== 0) throw new Error(`exit ${r.exitCode}: ${r.all.slice(0, 600)}`);
        if (!r.stdout.includes(sibling.sessionId)) throw new Error(`stdout: ${r.stdout.slice(0, 600)}`);
      });
      await ctx.step('real CLI: the same command from `reader` exits 1 and prints the reason, not "not found"', async () => {
        const r = await sandbox.run(['sessions', 'info', sibling.sessionId], { env: env(readerChild) });
        if (r.exitCode !== 1) throw new Error(`exit ${r.exitCode}: ${r.all.slice(0, 600)}`);
        if (!r.stderr.includes('workspace.session.start') || /not found/i.test(r.stderr)) {
          throw new Error(`stderr: ${r.stderr.slice(0, 600)}`);
        }
      });
    } finally {
      sandbox.dispose();
      await world.close();
    }
  },
);

// ── AGP-16 — a governed agent points the default agent only at a grant it holds ──
// Every `default` session runs with the default agent's grant. An agent with
// project.agent.write may move the default only to an agent whose grant it
// holds itself (the shared grant ceiling, iam/agent-grant-ceiling.ts).
flow(
  'AGP-16',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: ['PUT /v1/workspaces/:projectId/default-agent', 'GET /v1/workspaces/:projectId/files/content', 'PUT /v1/connectors/projects/:projectId/connectors/:slug/policies'],
  },
  async (ctx) => {
    const { world } = await governedWorld(ctx);
    const roster = manifest({
      worker: { kortix_permissions: ['project.agent.write', 'project.file.read'], connectors: [], secrets: [] },
      narrow: { kortix_permissions: ['project.agent.write'], connectors: [], secrets: [] },
      wide: { kortix_permissions: ['project.agent.write', 'project.file.read', 'project.secret.read'], connectors: [], secrets: [] },
    });
    const setDefault = (client: AgentSession['client'], agent: string) =>
      client.put('/v1/workspaces/:projectId/default-agent', { agent }, { params: { projectId: world.projectId } });
    const committedManifest = async () =>
      (await world.owner.get('/v1/workspaces/:projectId/files/content', { params: { projectId: world.projectId }, query: { path: 'kortix.yaml' } }))
        .status(200)
        .json<{ content: string }>().content;
    const mirrored = async () =>
      (await world.db.query("SELECT metadata->>'default_agent' AS agent FROM kortix.projects WHERE project_id = $1", [world.projectId])).rows[0]?.agent ?? null;
    try {
      let worker!: AgentSession;
      await ctx.step('commit agents worker, narrow and wide (wide also holds project.secret.read); a session of worker', async () => {
        await world.writeManifest(roster);
        worker = await world.mintAgentSession({ agent: 'worker', launcher: ctx.P.OWNER });
      });

      await ctx.step('the default agent runs every `default` session: worker moving it configures every agent, refused by default → 403 agent_boundary', async () => {
        assertDenial(await setDefault(worker.client, 'narrow'), 'agent_boundary');
      });

      await ctx.step('a person allows `@agents: always_run` on the Kortix connector; worker points the default at wide → 403 agent_grant_escalation naming project.secret.read; kortix.yaml and the mirror unchanged', async () => {
        (await world.owner.put('/v1/connectors/projects/:projectId/connectors/:slug/policies', { policies: [{ match: '@agents', action: 'always_run' }] },
          { params: { projectId: world.projectId, slug: 'kortix' }, timeoutMs: 60_000 })).status(200);
        const before = await committedManifest();
        const mirrorBefore = await mirrored();
        assertDenial(await setDefault(worker.client, 'wide'), 'agent_grant_escalation', 'project.secret.read');
        if ((await committedManifest()) !== before) throw new Error('a refused default-agent change was committed');
        if ((await mirrored()) !== mirrorBefore) throw new Error(`the default-agent mirror changed to ${await mirrored()}`);
      });

      await ctx.step('worker points the default at narrow (a grant it holds) → 200, kortix.yaml names narrow', async () => {
        (await setDefault(worker.client, 'narrow')).status(200).body().has('$.default_agent', 'narrow');
        if (!/^default_agent: narrow$/m.test(await committedManifest())) throw new Error('kortix.yaml does not name narrow');
      });

      await ctx.step('the owner (a person) points the default at wide → 200', async () => {
        (await setDefault(world.owner, 'wide')).status(200).body().has('$.default_agent', 'wide');
      });
    } finally {
      await world.close();
    }
  },
);

// ── AGP-17 — an agent calling an App is its own principal; who asked is a record ──
flow(
  'AGP-17',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 240_000,
    routes: [
      'POST /v1/workspaces/:projectId/apps',
      'PATCH /v1/workspaces/:projectId/apps/:appId/access',
      'POST /v1/workspaces/:projectId/apps/:appId/token',
      'GET /v1/workspaces/:projectId/jwks.json',
      'DELETE /v1/workspaces/:projectId/apps/:appId',
      'GET /v1/accounts/:accountId/iam/agent-identities',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await governedWorld(ctx);
    const human = await projectMember(team, project.id);
    const outsider = await projectMember(team, project.id);
    const params = { projectId: project.id };
    let appId = '';
    let jwks: { keys: Array<Record<string, unknown>> } = { keys: [] };
    const tokenAs = async (client: AgentSession['client']) => {
      const minted = await client.post('/v1/workspaces/:projectId/apps/:appId/token', {}, { params: { ...params, appId } });
      minted.status(200);
      return verifiedAppClaims(minted.json<{ token: string }>().token, jwks);
    };
    try {
      await world.fund();
      await ctx.step('commit `outreach` [project.app.read], apps: all; the human and the outsider may run it', async () => {
        await world.writeManifest(manifest({ outreach: { kortix_permissions: ['project.app.read'], apps: 'all' } }));
        await world.grantRun('outreach', human);
        await world.grantRun('outreach', outsider);
      });
      await ctx.step('the owner creates a Sales App restricted to the human; the project key set is published', async () => {
        const slug = `agp-sales-${Date.now().toString(36)}`;
        const created = await world.owner.post('/v1/workspaces/:projectId/apps', { slug, name: slug }, { params });
        created.status(201);
        appId = created.json<{ app_id: string }>().app_id;
        (await world.owner.patch('/v1/workspaces/:projectId/apps/:appId/access', { mode: 'restricted', member_ids: [human.userId] },
          { params: { ...params, appId } })).status(200);
        (await world.owner.post('/v1/workspaces/:projectId/apps/:appId/token', {}, { params: { ...params, appId } })).status(200);
        jwks = (await ctx.client.as(ctx.P.ANON).get('/v1/workspaces/:projectId/jwks.json', { params })).status(200).json();
      });
      const serviceAccountId = await world.serviceAccountId('outreach');

      const attended = await world.mintAgentSession({ agent: 'outreach', launcher: human });
      await ctx.step("the human's `outreach` session: sub = the agent itself, no role; act records the session and the human as on_behalf_of", async () => {
        const claims = await tokenAs(attended.client);
        if (claims.sub !== serviceAccountId || claims.role !== undefined || claims.kind !== 'agent') {
          throw new Error(`attended claims ${JSON.stringify(claims)}`);
        }
        const act = claims.act;
        if (!act || act.sub !== serviceAccountId || act.agent !== 'outreach' || act.session_id !== attended.sessionId || act.on_behalf_of !== human.userId) {
          throw new Error(`act ${JSON.stringify(act)}, expected outreach, session ${attended.sessionId}, on_behalf_of the human`);
        }
        if (claims.session_kind !== undefined) throw new Error('an agent token claims browser provenance');
      });

      const unattended = await world.mintAgentSession({ agent: 'outreach', launcher: null });
      await ctx.step('a trigger run of `outreach`: sub = its service account, no role, no groups, act = the agent', async () => {
        const claims = await tokenAs(unattended.client);
        if (claims.sub !== serviceAccountId || claims.role !== undefined || (claims.groups ?? []).length !== 0) {
          throw new Error(`unattended claims ${JSON.stringify(claims)}`);
        }
        if (claims.kind !== 'agent' || claims.act?.sub !== serviceAccountId || claims.act?.agent !== 'outreach') {
          throw new Error(`unattended act ${JSON.stringify(claims)}`);
        }
      });

      const outsiderRun = await world.mintAgentSession({ agent: 'outreach', launcher: outsider });
      await ctx.step("the outsider's session: the agent opens the App by its own grant (apps: all), never as the outsider: sub = the agent, act records the outsider", async () => {
        const claims = await tokenAs(outsiderRun.client);
        if (claims.sub !== serviceAccountId || claims.kind !== 'agent' || claims.act?.on_behalf_of !== outsider.userId || claims.role !== undefined) {
          throw new Error(`outsider-run claims ${JSON.stringify(claims)}`);
        }
      });

      await ctx.step("the human's own sign-in: sub = the human, no kind, no act", async () => {
        const claims = await tokenAs(ctx.client.as(human));
        if (claims.sub !== human.userId || claims.kind !== undefined || claims.act !== undefined) {
          throw new Error(`own claims ${JSON.stringify(claims)}`);
        }
      });
    } finally {
      if (appId) await world.owner.del('/v1/workspaces/:projectId/apps/:appId', { params: { ...params, appId } }).catch(() => {});
      await world.close();
    }
  },
);

type AppClaims = {
  sub: string; role?: string; email?: string; groups?: string[]; kind?: string; session_kind?: string;
  act?: { sub: string; agent?: string; session_id?: string; on_behalf_of?: string };
};

/** The claims of an App sign-in token, after checking its ES256 signature against the published key set. */
function verifiedAppClaims(token: string, jwks: { keys: Array<Record<string, unknown>> }): AppClaims {
  const [h, p, s] = token.split('.');
  const header = JSON.parse(Buffer.from(h!, 'base64url').toString()) as { kid: string; alg: string };
  const jwk = jwks.keys.find((key) => key.kid === header.kid);
  if (header.alg !== 'ES256' || !jwk) throw new Error(`no key ${header.kid} in the published key set`);
  const ok = verify('sha256', Buffer.from(`${h}.${p}`),
    { key: createPublicKey({ key: jwk as never, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(s!, 'base64url'));
  if (!ok) throw new Error('the token signature does not verify against the project key set');
  return JSON.parse(Buffer.from(p!, 'base64url').toString()) as AppClaims;
}

// ── AGP-18 — an agent without access asks for it; whoever may grant it decides ──
flow(
  'AGP-18',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 240_000,
    routes: [
      'POST /v1/workspaces/:projectId/apps',
      'PATCH /v1/workspaces/:projectId/apps/:appId/access',
      'POST /v1/workspaces/:projectId/apps/:appId/token',
      'POST /v1/workspaces/:projectId/grant-requests',
      'GET /v1/workspaces/:projectId/grant-requests',
      'POST /v1/workspaces/:projectId/grant-requests/:requestId/decide',
      'GET /v1/workspaces/:projectId/asks',
      'POST /v1/workspaces/:projectId/asks/:askId/answer',
      'GET /v1/workspaces/:projectId/agents/:agentName/config',
      'DELETE /v1/workspaces/:projectId/apps/:appId',
      'GET /v1/accounts/:accountId/iam/agent-identities',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await governedWorld(ctx);
    const human = await projectMember(team, project.id);
    const params = { projectId: project.id };
    let appId = '';
    let slug = '';
    try {
      await world.fund();
      await ctx.step('commit `outreach` [project.app.read] with no Apps; the member may run it', async () => {
        await world.writeManifest(manifest({ outreach: { kortix_permissions: ['project.app.read'] } }));
        await world.grantRun('outreach', human);
      });
      await ctx.step('the owner creates a Sales App restricted to the member', async () => {
        slug = `agp-req-${Date.now().toString(36)}`;
        const created = await world.owner.post('/v1/workspaces/:projectId/apps', { slug, name: slug }, { params });
        created.status(201);
        appId = created.json<{ app_id: string }>().app_id;
        (await world.owner.patch('/v1/workspaces/:projectId/apps/:appId/access', { mode: 'restricted', member_ids: [human.userId] },
          { params: { ...params, appId } })).status(200);
      });

      const session = await world.mintAgentSession({ agent: 'outreach', launcher: human });
      let askId = '';
      let requestId = '';
      await ctx.step('the agent is refused the App (403 agent_app_not_granted) and the refusal names the request to make', async () => {
        const refused = await session.client.post('/v1/workspaces/:projectId/apps/:appId/token', {}, { params: { ...params, appId } });
        refused.status(403).body().has('$.code', 'agent_app_not_granted').has('$.request_access.resource_type', 'app').has('$.request_access.resource_id', slug);
      });
      await ctx.step('the agent asks for it (202, open); asking again returns the same request', async () => {
        const asked = await session.client.post('/v1/workspaces/:projectId/grant-requests',
          { resource_type: 'app', resource_id: slug, reason: 'Write leads into the Sales App' }, { params });
        asked.status(202).body().has('$.status', 'open').has('$.requester_type', 'agent').has('$.agent_name', 'outreach');
        requestId = asked.json<{ request_id: string; ask_id: string }>().request_id;
        askId = asked.json<{ ask_id: string }>().ask_id;
        if (askId !== `grant:${requestId}`) throw new Error(`ask id ${askId}`);
        // The Review link the agent passes on: this workspace's Review page with the ask selected.
        const reviewUrl = asked.json<{ review_url?: string }>().review_url ?? '';
        if (!reviewUrl.endsWith(`/workspaces/${project.id}/review?id=${encodeURIComponent(askId)}`)) throw new Error(`review_url ${reviewUrl}`);
        const again = await session.client.post('/v1/workspaces/:projectId/grant-requests',
          { resource_type: 'app', resource_id: slug }, { params });
        again.status(202).body().has('$.request_id', requestId);
      });
      await ctx.step('the owner sees it in the asks inbox as kind `grant`', async () => {
        const asks = await world.owner.get('/v1/workspaces/:projectId/asks', { params });
        asks.status(200);
        const found = (asks.json<{ asks: Array<{ id: string; kind: string; grant?: { resource_id: string } }> }>().asks ?? []).find((a) => a.id === askId);
        if (!found || found.kind !== 'grant' || found.grant?.resource_id !== slug) throw new Error(`asks ${asks.text()}`);
      });
      await ctx.step('the agent cannot approve its own request (403 ASK_REQUIRES_HUMAN)', async () => {
        (await session.client.post('/v1/workspaces/:projectId/grant-requests/:requestId/decide', { decision: 'allow' }, { params: { ...params, requestId } }))
          .status(403).body().has('$.code', 'ASK_REQUIRES_HUMAN');
      });
      await ctx.step('the member may not give an agent an App (no project.agent.write): 403, and the request stays open', async () => {
        const refused = await ctx.client.as(human).post('/v1/workspaces/:projectId/grant-requests/:requestId/decide', { decision: 'allow' }, { params: { ...params, requestId } });
        if (refused.statusCode !== 403) throw new Error(`member allow answered ${refused.statusCode}: ${refused.text()}`);
        const open = await world.owner.get('/v1/workspaces/:projectId/grant-requests', { params });
        const row = open.json<{ requests: Array<{ request_id: string; status: string }> }>().requests.find((r) => r.request_id === requestId);
        if (row?.status !== 'open') throw new Error(`after a refused allow: ${JSON.stringify(row)}`);
      });
      await ctx.step("the owner allows it through the asks inbox: outreach's YAML lists the App", async () => {
        const answered = await world.owner.post('/v1/workspaces/:projectId/asks/:askId/answer', { decision: 'allow' }, { params: { ...params, askId } });
        answered.status(200).body().has('$.decision', 'allow').has('$.outcome', 'granted');
        const config = await world.owner.get('/v1/workspaces/:projectId/agents/:agentName/config', { params: { ...params, agentName: 'outreach' } });
        config.status(200);
        if (!config.text().includes(slug)) throw new Error(`outreach config does not list ${slug}: ${config.text()}`);
      });
      await ctx.step("the agent's next session gets into the App: the token names the agent", async () => {
        // The approval committed kortix.yaml itself: the fixture follows that head.
        await world.adoptManifestHead();
        const next = await world.mintAgentSession({ agent: 'outreach', launcher: human });
        const minted = await next.client.post('/v1/workspaces/:projectId/apps/:appId/token', {}, { params: { ...params, appId } });
        minted.status(200);
        const claims = JSON.parse(Buffer.from(minted.json<{ token: string }>().token.split('.')[1]!, 'base64url').toString()) as { sub: string; act?: { agent?: string } };
        if (claims.sub !== (await world.serviceAccountId('outreach')) || claims.act?.agent !== 'outreach') throw new Error(`claims ${JSON.stringify(claims)}`);
      });
      await ctx.step('a request for a permission the owner denies is closed as denied, and nothing is granted', async () => {
        const asked = await session.client.post('/v1/workspaces/:projectId/grant-requests',
          { resource_type: 'permission', resource_id: 'project.secret.read', reason: 'read the CRM key' }, { params });
        asked.status(202);
        const id = asked.json<{ request_id: string }>().request_id;
        (await world.owner.post('/v1/workspaces/:projectId/grant-requests/:requestId/decide', { decision: 'deny' }, { params: { ...params, requestId: id } }))
          .status(200).body().has('$.decision', 'deny');
        const config = await world.owner.get('/v1/workspaces/:projectId/agents/:agentName/config', { params: { ...params, agentName: 'outreach' } });
        if (config.text().includes('project.secret.read')) throw new Error('a denied permission was granted');
        (await world.owner.post('/v1/workspaces/:projectId/grant-requests/:requestId/decide', { decision: 'allow' }, { params: { ...params, requestId: id } }))
          .status(409).body().has('$.code', 'ALREADY_DECIDED');
      });
      await ctx.step('real CLI with the agent\'s session token: `kortix access ask connector crm` exits 0 and prints its Review link; `kortix access asks --json` lists it; the owner denies it', async () => {
        const sandbox = new CliSandbox('agp18');
        try {
          const asked = await sandbox.run(['access', 'ask', 'connector', 'crm', '--reason', 'sync leads', '--json'], { env: cliEnv(ctx, session, project.id) });
          if (asked.exitCode !== 0) throw new Error(`kortix access ask: exit ${asked.exitCode}: ${asked.all.slice(0, 600)}`);
          const request = JSON.parse(asked.stdout) as { request_id: string; resource_type: string; agent_name: string };
          if (request.resource_type !== 'connector' || request.agent_name !== 'outreach') throw new Error(`asked ${asked.stdout}`);
          const text = await sandbox.run(['access', 'ask', 'connector', 'crm'], { env: cliEnv(ctx, session, project.id) });
          if (text.exitCode !== 0 || !text.stdout.includes(`review?id=grant%3A${request.request_id}`)) throw new Error(`kortix access ask prints no Review link: ${text.all.slice(0, 600)}`);
          const listed = await sandbox.run(['access', 'asks', '--json'], { env: cliEnv(ctx, session, project.id) });
          if (listed.exitCode !== 0 || !listed.stdout.includes(request.request_id)) throw new Error(`kortix access asks: exit ${listed.exitCode}: ${listed.all.slice(0, 600)}`);
          (await world.owner.post('/v1/workspaces/:projectId/grant-requests/:requestId/decide', { decision: 'deny' }, { params: { ...params, requestId: request.request_id } }))
            .status(200);
        } finally {
          sandbox.dispose?.();
        }
      });
      await ctx.step('a person cannot ask for a workspace permission: 400 (roles come from an admin)', async () => {
        (await ctx.client.as(human).post('/v1/workspaces/:projectId/grant-requests', { resource_type: 'permission', resource_id: 'project.secret.read' }, { params }))
          .status(400).body().has('$.code', 'grant_request_unsupported');
      });
    } finally {
      if (appId) await world.owner.del('/v1/workspaces/:projectId/apps/:appId', { params: { ...params, appId } }).catch(() => {});
      await world.close();
    }
  },
);

// ── AGP-19 — one item onto an agent's list: it only widens, a writer gives it, a Kortix permission only its holder ──
flow(
  'AGP-19',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 240_000,
    routes: [
      'POST /v1/workspaces/:projectId/agents/:agentName/grants',
      'GET /v1/workspaces/:projectId/agents/:agentName/config',
      'POST /v1/projects/:projectId/resource-grants',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await governedWorld(ctx);
    const human = await projectMember(team, project.id);
    const params = { projectId: project.id };
    const slug = `agp-crm-${Date.now().toString(36)}`;
    const give = (client: AgentSession['client'], agentName: string, body: Record<string, unknown>) =>
      client.post('/v1/workspaces/:projectId/agents/:agentName/grants', body, { params: { ...params, agentName } });
    const configOf = async (agentName: string): Promise<string> => {
      const r = await world.owner.get('/v1/workspaces/:projectId/agents/:agentName/config', { params: { ...params, agentName } });
      r.status(200);
      return r.text();
    };
    try {
      await ctx.step('commit `outreach` [project.app.read, project.agent.write] with no Apps; the member may run it', async () => {
        await world.writeManifest(manifest({ outreach: { kortix_permissions: ['project.app.read', 'project.agent.write'] } }));
        await world.grantRun('outreach', human);
        if ((await configOf('outreach')).includes(slug)) throw new Error(`outreach already lists ${slug}`);
      });
      await ctx.step("the owner gives outreach one App (200, already_granted: false); outreach's config lists it", async () => {
        (await give(world.owner, 'outreach', { kind: 'apps', item: slug })).status(200).body()
          .has('$.ok', true).has('$.agent', 'outreach').has('$.kind', 'apps').has('$.item', slug).has('$.already_granted', false);
        const config = await configOf('outreach');
        if (!config.includes(slug)) throw new Error(`outreach config does not list ${slug}: ${config}`);
      });
      await ctx.step('the same grant again changes nothing (200, already_granted: true)', async () => {
        (await give(world.owner, 'outreach', { kind: 'apps', item: slug })).status(200).body().has('$.already_granted', true);
      });
      await ctx.step('a member without project.agent.write is refused (403 project_role_insufficient); the config is unchanged', async () => {
        const other = `${slug}-member`;
        assertDenial(await give(ctx.client.as(human), 'outreach', { kind: 'apps', item: other }), 'project_role_insufficient', 'project.agent.write');
        if ((await configOf('outreach')).includes(other)) throw new Error(`a refused grant wrote ${other}`);
      });
      await ctx.step('an undeclared agent answers 404 agent_not_found; an unknown kind answers 400 with the `kind` issue', async () => {
        (await give(world.owner, 'ghost', { kind: 'apps', item: slug })).status(404).body().has('$.code', 'agent_not_found');
        (await give(world.owner, 'outreach', { kind: 'channels', item: 'bash' })).status(400).body()
          .has('$.message', 'Validation failed').has('$.issues[0].path[0]', 'kind').has('$.issue_count', 1);
      });

      // The grant above committed kortix.yaml itself: the session resolves at that head.
      await world.adoptManifestHead();
      const session = await world.mintAgentSession({ agent: 'outreach', launcher: human });
      await ctx.step("outreach's session cannot give itself a Kortix permission it does not hold (403 grant_exceeds_own_access)", async () => {
        const refused = await give(session.client, 'outreach', { kind: 'kortix_permissions', item: 'project.secret.read' });
        refused.status(403).body().has('$.code', 'grant_exceeds_own_access').has('$.action', 'project.secret.read');
        if ((await configOf('outreach')).includes('project.secret.read')) throw new Error('a refused permission was written');
      });
      await ctx.step("outreach's session cannot widen another agent's list (403 agent_boundary)", async () => {
        assertDenial(await give(session.client, 'kortix', { kind: 'apps', item: slug }), 'agent_boundary');
      });
    } finally {
      await world.close();
    }
  },
);

// ── AGP-20 — every resource is requestable; only a person who may grant it sees and decides it ──
flow(
  'AGP-20',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 240_000,
    routes: [
      'POST /v1/workspaces/:projectId/apps',
      'PATCH /v1/workspaces/:projectId/apps/:appId/access',
      'GET /v1/workspaces/:projectId/apps/:appId/access',
      'POST /v1/workspaces/:projectId/grant-requests',
      'GET /v1/workspaces/:projectId/grant-requests',
      'POST /v1/workspaces/:projectId/grant-requests/:requestId/decide',
      'GET /v1/workspaces/:projectId/needs-you',
      'GET /v1/workspaces/:projectId/access',
      'GET /v1/workspaces/:projectId/agents/:agentName/config',
      'POST /v1/workspaces/:projectId/apps/:appId/token',
      'POST /v1/workspaces/:projectId/agents/:agentName/grants',
      'DELETE /v1/workspaces/:projectId/apps/:appId',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await governedWorld(ctx);
    const asker = await projectMember(team, project.id);
    const bystander = await projectMember(team, project.id);
    const params = { projectId: project.id };
    let appId = '';
    try {
      await world.fund();
      await world.writeManifest(manifest({ outreach: { kortix_permissions: ['project.app.read'], skills: [] } }, 'skills:\n  agp20-skill: skills/agp20-skill\n'));
      await world.grantRun('outreach', asker);
      const slug = `agp20-${Date.now().toString(36)}`;
      await ctx.step('the owner creates an App restricted to another member', async () => {
        const created = await world.owner.post('/v1/workspaces/:projectId/apps', { slug, name: slug }, { params });
        created.status(201);
        appId = created.json<{ app_id: string }>().app_id;
        (await world.owner.patch('/v1/workspaces/:projectId/apps/:appId/access', { mode: 'restricted', member_ids: [bystander.userId] }, { params: { ...params, appId } })).status(200);
      });

      let requestId = '';
      await ctx.step('a member asks for the App (202, open); an App that does not exist → 404 grant_resource_not_found', async () => {
        const asked = await ctx.client.as(asker).post('/v1/workspaces/:projectId/grant-requests', { resource_type: 'app', resource_id: slug, reason: 'open the pipeline' }, { params });
        asked.status(202).body().has('$.status', 'open').has('$.requester_type', 'user').has('$.ask_id', null);
        const request = asked.json<{ request_id: string; review_url?: string }>();
        requestId = request.request_id;
        if (!request.review_url?.endsWith(`/workspaces/${project.id}/review?id=request%3A${requestId}`)) throw new Error(`review_url ${request.review_url}`);
        (await ctx.client.as(asker).post('/v1/workspaces/:projectId/grant-requests', { resource_type: 'app', resource_id: `${slug}-missing` }, { params }))
          .status(404).body().has('$.code', 'grant_resource_not_found');
      });
      await ctx.step('another member neither sees the request nor may deny it (403 grant_decider_not_allowed); it stays open', async () => {
        const listed = await ctx.client.as(bystander).get('/v1/workspaces/:projectId/grant-requests', { params });
        listed.status(200);
        if (listed.text().includes(requestId)) throw new Error('a member who may not decide sees the request');
        (await ctx.client.as(bystander).post('/v1/workspaces/:projectId/grant-requests/:requestId/decide', { decision: 'deny' }, { params: { ...params, requestId } }))
          .status(403).body().has('$.code', 'grant_decider_not_allowed');
        const own = await ctx.client.as(asker).get('/v1/workspaces/:projectId/grant-requests', { params });
        if (!own.text().includes(requestId)) throw new Error(`the asker does not see their own request: ${own.text()}`);
      });
      await ctx.step("with Needs you on (kortix_v2_ux), the owner's list holds the request no session carries, linked to Review", async () => {
        await world.setFeature('kortix_v2_ux', true);
        const needs = await world.owner.get('/v1/workspaces/:projectId/needs-you', { params });
        needs.status(200);
        const item = needs.json<{ items: Array<{ id: string; kind: string; href: string; session_id: string | null }> }>().items.find((i) => i.id === `ask:grant:${requestId}`);
        if (!item || item.kind !== 'grant' || item.session_id !== null || !item.href.includes(`/review?id=${encodeURIComponent(`request:${requestId}`)}`)) throw new Error(`needs-you ${needs.text().slice(0, 800)}`);
        const bystanderNeeds = await ctx.client.as(bystander).get('/v1/workspaces/:projectId/needs-you', { params });
        if (bystanderNeeds.text().includes(requestId)) throw new Error("a member who may not decide sees it in Needs you");
      });
      await ctx.step("the owner allows it: 200 granted, and the App's access list holds the member", async () => {
        (await world.owner.post('/v1/workspaces/:projectId/grant-requests/:requestId/decide', { decision: 'allow' }, { params: { ...params, requestId } }))
          .status(200).body().has('$.outcome', 'granted');
        const access = await world.owner.get('/v1/workspaces/:projectId/apps/:appId/access', { params: { ...params, appId } });
        access.status(200);
        if (!access.json<{ member_ids: string[] }>().member_ids.includes(asker.userId!)) throw new Error(`access ${access.text()}`);
      });
      await ctx.step('a member asks for the manager role; the owner allows it; the member is a manager', async () => {
        (await ctx.client.as(asker).post('/v1/workspaces/:projectId/grant-requests', { resource_type: 'role', resource_id: 'owner' }, { params }))
          .status(400).body().has('$.code', 'grant_request_unsupported');
        const asked = await ctx.client.as(asker).post('/v1/workspaces/:projectId/grant-requests', { resource_type: 'role', resource_id: 'manager', reason: 'run the team' }, { params });
        asked.status(202);
        (await world.owner.post('/v1/workspaces/:projectId/grant-requests/:requestId/decide', { decision: 'allow' }, { params: { ...params, requestId: asked.json<{ request_id: string }>().request_id } }))
          .status(200).body().has('$.outcome', 'granted');
        const members = await world.owner.get('/v1/workspaces/:projectId/access', { params });
        members.status(200);
        const row = (members.json<{ members?: Array<{ user_id: string; project_role: string }> }>().members ?? []).find((m) => m.user_id === asker.userId);
        if (row?.project_role !== 'manager') throw new Error(`access ${members.text().slice(0, 800)}`);
      });
      const session = await world.mintAgentSession({ agent: 'outreach', launcher: asker });
      await ctx.step("the agent asks for a skill the workspace does not register → 400 grant_request_invalid; for a registered one, the owner allows it and outreach's config lists it", async () => {
        (await session.client.post('/v1/workspaces/:projectId/grant-requests', { resource_type: 'skill', resource_id: 'agp20-missing' }, { params }))
          .status(400).body().has('$.code', 'grant_request_invalid');
        const asked = await session.client.post('/v1/workspaces/:projectId/grant-requests', { resource_type: 'skill', resource_id: 'agp20-skill', reason: 'write the brief' }, { params });
        asked.status(202).body().has('$.resource_type', 'skill');
        const decided = await world.owner.post('/v1/workspaces/:projectId/grant-requests/:requestId/decide', { decision: 'allow' }, { params: { ...params, requestId: asked.json<{ request_id: string }>().request_id } });
        decided.status(200).body().has('$.outcome', 'granted');
        const config = await world.owner.get('/v1/workspaces/:projectId/agents/:agentName/config', { params: { ...params, agentName: 'outreach' } });
        if (!config.text().includes('agp20-skill')) throw new Error(`outreach config does not list the skill: ${config.text()}`);
      });
      await ctx.step('the agent builds an App while the member drives it: the agent made it, the member is on its list, and the agent opens it', async () => {
        await world.writeManifest(manifest({ outreach: { kortix_permissions: ['project.app.read', 'project.app.write', 'project.app.admin'], skills: [] } }, 'skills:\n  agp20-skill: skills/agp20-skill\n'));
        const builder = await world.mintAgentSession({ agent: 'outreach', launcher: asker });
        const built = `${slug}-own`;
        const created = await builder.client.post('/v1/workspaces/:projectId/apps', { slug: built, name: built }, { params });
        created.status(201);
        const ownId = created.json<{ app_id: string }>().app_id;
        try {
          const access = await world.owner.get('/v1/workspaces/:projectId/apps/:appId/access', { params: { ...params, appId: ownId } });
          access.status(200).body().has('$.mode', 'restricted');
          if (JSON.stringify(access.json<{ member_ids: string[] }>().member_ids) !== JSON.stringify([asker.userId])) throw new Error(`access ${access.text()}`);
          const minted = await builder.client.post('/v1/workspaces/:projectId/apps/:appId/token', {}, { params: { ...params, appId: ownId } });
          minted.status(200);
        } finally {
          await world.owner.del('/v1/workspaces/:projectId/apps/:appId', { params: { ...params, appId: ownId } }).catch(() => {});
        }
      });
      await ctx.step("an App in the agent's grant opens for it but is not its to manage: token 200; its policy, a change and a delete → 404", async () => {
        (await world.owner.post('/v1/workspaces/:projectId/agents/:agentName/grants', { kind: 'apps', item: slug }, { params: { ...params, agentName: 'outreach' } }))
          .status(200);
        await world.adoptManifestHead();
        const agent = await world.mintAgentSession({ agent: 'outreach', launcher: asker });
        const app = { params: { ...params, appId } };
        (await agent.client.post('/v1/workspaces/:projectId/apps/:appId/token', {}, app)).status(200);
        (await agent.client.get('/v1/workspaces/:projectId/apps/:appId/access', app)).status(404);
        (await agent.client.patch('/v1/workspaces/:projectId/apps/:appId/access', { mode: 'public' }, app)).status(404);
        (await agent.client.del('/v1/workspaces/:projectId/apps/:appId', app)).status(404);
        (await world.owner.get('/v1/workspaces/:projectId/apps/:appId/access', app)).status(200).body().has('$.mode', 'restricted');
      });
      await ctx.step('an agent asking for a role or to call another agent → 400 grant_request_unsupported', async () => {
        for (const resource_type of ['role', 'agent']) {
          (await session.client.post('/v1/workspaces/:projectId/grant-requests', { resource_type, resource_id: 'manager' }, { params }))
            .status(400).body().has('$.code', 'grant_request_unsupported');
        }
      });
    } finally {
      if (appId) await world.owner.del('/v1/workspaces/:projectId/apps/:appId', { params: { ...params, appId } }).catch(() => {});
      await world.close();
    }
  },
);

// ── AGP-21 — a person asks for a session they may not read; only who may share it sees and decides it ──
flow(
  'AGP-21',
  {
    domain: 'agent-principals',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      'GET /v1/workspaces/:projectId/sessions/:sessionId',
      'GET /v1/sessions/:sessionId',
      'PUT /v1/workspaces/:projectId/sessions/:sessionId/sharing',
      'POST /v1/workspaces/:projectId/grant-requests',
      'GET /v1/workspaces/:projectId/grant-requests',
      'POST /v1/workspaces/:projectId/grant-requests/:requestId/decide',
      'GET /v1/notifications',
    ],
  },
  async (ctx) => {
    const SESSION = '/v1/workspaces/:projectId/sessions/:sessionId';
    const REQUESTS = '/v1/workspaces/:projectId/grant-requests';
    const DECIDE = '/v1/workspaces/:projectId/grant-requests/:requestId/decide';
    const TITLE = 'Synthetic quarterly plan';
    const { team, project, world } = await governedWorld(ctx);
    const [sharer, asker, colleague] = [await projectMember(team, project.id), await projectMember(team, project.id), await projectMember(team, project.id)];
    const as = (who: Principal) => ctx.client.as(who);
    const params = { projectId: project.id };
    const ask = (who: Principal, resource_id: string, reason?: string) =>
      as(who).post(REQUESTS, { resource_type: 'session', resource_id, level: 'read', ...(reason ? { reason } : {}) }, { params });
    const decide = (who: Principal, requestId: string, decision: 'allow' | 'deny') => as(who).post(DECIDE, { decision }, { params: { ...params, requestId } });
    const read = (who: Principal, sessionId: string) => as(who).get(SESSION, { params: { ...params, sessionId } });
    const requestsOf = async (who: Principal) =>
      (await as(who).get(REQUESTS, { params })).status(200).json<{ requests: Array<{ request_id: string; requester_name?: string | null; resource_name?: string | null }> }>().requests;
    const noMarker = (label: string, text: string) => {
      if (text.includes('request_access')) throw new Error(`${label} offers a request: ${text}`);
    };
    try {
      const sessionId = await insertSession(world, sharer.userId!, 'private', { metadata: { name: TITLE } });

      await ctx.step("a member opening a colleague's private session → 404 that names the request and nothing about the session", async () => {
        const refused = await read(asker, sessionId);
        refused.status(404).body()
          .has('$.request_access.resource_type', 'session').has('$.request_access.resource_id', sessionId).has('$.request_access.level', 'read');
        if (refused.text().includes(TITLE) || refused.text().includes(sharer.userId!)) throw new Error(`the refusal leaks the session: ${refused.text()}`);
      });
      await ctx.step("no request is offered for an unknown or a deleted session, one whose person left, one in another member's direct chat, by the id-only lookup, or to a person outside the workspace", async () => {
        const deleted = await insertSession(world, sharer.userId!, 'private', { metadata: { deletedAt: new Date().toISOString() } });
        const orphaned = await insertSession(world, crypto.randomUUID(), 'private');
        const dm = await world.db.query<{ space_id: string }>(
          `INSERT INTO kortix.project_spaces (account_id, project_id, kind, name, dm_user_id, dm_agent_name, created_by)
           VALUES ($1, $2, 'dm', 'kortix', $3, 'kortix', $3) RETURNING space_id`,
          [team.id, project.id, sharer.userId],
        );
        const spaceId = dm.rows[0]?.space_id;
        const thread = await insertSession(world, sharer.userId!, 'private', { spaceId });
        const dmRun = await insertSession(world, sharer.userId!, 'private', { spaceId, metadata: { source: 'trigger:nightly', trigger_kind: 'git', trigger_slug: 'nightly' } });
        await world.db.query('UPDATE kortix.project_sessions SET created_by = NULL WHERE session_id = $1', [dmRun]);
        for (const id of [crypto.randomUUID(), deleted, orphaned, thread, dmRun]) {
          noMarker('a session no request opens', (await read(asker, id)).status(404).text());
          (await ask(asker, id)).status(404).body().has('$.code', 'grant_resource_not_found');
        }
        noMarker('the lookup by id', (await as(asker).get('/v1/sessions/:sessionId', { params: { sessionId } })).status(404).text());
        noMarker('a non-member', (await read(ctx.P.NONMEMBER, sessionId)).status([403, 404]).text());
        (await ask(ctx.P.NONMEMBER, sessionId)).status([403, 404]);
        (await ask(sharer, sessionId)).status(400).body().has('$.code', 'grant_already_held');
      });

      let requestId = '';
      await ctx.step('the member asks (202 open); asking again returns the same request', async () => {
        const asked = await ask(asker, sessionId, 'I pick this up next week');
        asked.status(202).body().has('$.status', 'open').has('$.requester_type', 'user');
        requestId = asked.json<{ request_id: string }>().request_id;
        (await ask(asker, sessionId)).status(202).body().has('$.request_id', requestId);
      });
      await ctx.step('the asker sees their own request without the session title; a colleague and a workspace manager who may not share the session neither see nor decide it', async () => {
        const own = (await requestsOf(asker)).find((r) => r.request_id === requestId);
        if (!own || JSON.stringify(own).includes(TITLE)) throw new Error(`own request ${JSON.stringify(own)}`);
        for (const who of [colleague, ctx.P.OWNER]) {
          if ((await requestsOf(who)).some((r) => r.request_id === requestId)) throw new Error('a person who may not share the session sees the request');
          (await decide(who, requestId, 'allow')).status(403).body().has('$.code', 'grant_decider_not_allowed');
        }
        (await decide(asker, requestId, 'allow')).status(403);
        (await read(asker, sessionId)).status(404);
      });
      await ctx.step('the session owner is told once, with a link to Review, and reads who asks for which session', async () => {
        const row = await waitFor(async () => {
          const inbox = (await as(sharer).get('/v1/notifications', { query: { limit: 50 } })).status(200).json<{ notifications: Array<{ kind: string; session_id: string | null; title: string; body: string; url: string; resolved: boolean }> }>();
          const rows = inbox.notifications.filter((n) => n.session_id === sessionId);
          if (rows.length > 1) throw new Error(`told ${rows.length} times`);
          return rows[0];
        }, { until: (found) => found !== undefined, timeoutMs: 15_000, intervalMs: 250, description: 'the owner is told' });
        if (row?.kind !== 'permission' || row.title !== TITLE || row.resolved || !row.body.includes('asks for access') || !row.url.includes('/review')) throw new Error(`notification ${JSON.stringify(row)}`);
        const seen = (await requestsOf(sharer)).find((r) => r.request_id === requestId);
        if (seen?.resource_name !== TITLE || !seen.requester_name) throw new Error(`the owner sees ${JSON.stringify(seen)}`);
      });
      await ctx.step('the owner denies: the session stays private and the member may ask again', async () => {
        (await decide(sharer, requestId, 'deny')).status(200).body().has('$.outcome', null);
        const told = (await as(sharer).get('/v1/notifications', { query: { limit: 50 } })).status(200).json<{ notifications: Array<{ session_id: string | null; resolved: boolean }> }>();
        if (!told.notifications.every((n) => n.session_id !== sessionId || n.resolved)) throw new Error('a decided request still waits on the owner');
        (await read(sharer, sessionId)).status(200).body().has('$.visibility', 'private').has('$.sharing.mode', 'private');
        (await read(asker, sessionId)).status(404);
        (await decide(sharer, requestId, 'allow')).status(409);
        const again = await ask(asker, sessionId);
        again.status(202);
        const next = again.json<{ request_id: string }>().request_id;
        if (next === requestId) throw new Error('a denied request was reused');
        requestId = next;
      });
      await ctx.step('the owner allows: the member reads the session, and the people it was shared with keep it', async () => {
        (await as(sharer).put('/v1/workspaces/:projectId/sessions/:sessionId/sharing', { mode: 'members', memberIds: [colleague.userId] }, { params: { ...params, sessionId } })).status(200);
        (await decide(sharer, requestId, 'allow')).status(200).body().has('$.outcome', 'granted');
        (await read(asker, sessionId)).status(200).body().has('$.can_manage_sharing', false);
        (await read(colleague, sessionId)).status(200);
        const members = (await read(sharer, sessionId)).status(200).json<{ sharing: { mode: string; memberIds: string[] } }>().sharing;
        if (members.mode !== 'members' || members.memberIds.length !== 2) throw new Error(`sharing ${JSON.stringify(members)}`);
      });
      await ctx.step('a request for a session shared with the workspace since then is granted without narrowing it', async () => {
        const wide = await insertSession(world, sharer.userId!, 'private');
        const asked = (await ask(asker, wide)).status(202).json<{ request_id: string }>().request_id;
        (await as(sharer).put('/v1/workspaces/:projectId/sessions/:sessionId/sharing', { mode: 'project' }, { params: { ...params, sessionId: wide } })).status(200);
        (await decide(sharer, asked, 'allow')).status(200).body().has('$.outcome', 'granted');
        (await read(colleague, wide)).status(200).body().has('$.visibility', 'project');
      });
      await ctx.step('a trigger run no person owns: the workspace manager sees and allows the request', async () => {
        const run = await insertSession(world, sharer.userId!, 'private', { metadata: { name: 'Synthetic nightly run', source: 'trigger:nightly', trigger_kind: 'git', trigger_slug: 'nightly' } });
        await world.db.query('UPDATE kortix.project_sessions SET created_by = NULL WHERE session_id = $1', [run]);
        const asked = (await ask(asker, run)).status(202).json<{ request_id: string }>().request_id;
        if ((await requestsOf(colleague)).some((r) => r.request_id === asked)) throw new Error('a member sees the request for a trigger run');
        (await decide(ctx.P.OWNER, asked, 'allow')).status(200).body().has('$.outcome', 'granted');
        (await read(asker, run)).status(200).body().has('$.can_manage_sharing', false);
      });
      await ctx.step('an agent session may not ask for a session → 400 grant_request_unsupported', async () => {
        await world.fund();
        await world.writeManifest(manifest({ outreach: { kortix_permissions: ['project.session.read'], skills: [] } }));
        await world.grantRun('outreach', asker);
        const session = await world.mintAgentSession({ agent: 'outreach', launcher: asker });
        (await session.client.post(REQUESTS, { resource_type: 'session', resource_id: sessionId, level: 'read' }, { params }))
          .status(400).body().has('$.code', 'grant_request_unsupported');
      });
    } finally {
      await world.close();
    }
  },
);
