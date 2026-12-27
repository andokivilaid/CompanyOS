/**
 * Agent roles and Kortix permission rules (Drive-style Access Plan, decisions
 * AD86 and AD95). Maps to spec §5 IAM-70..IAM-74.
 *
 * AD86: every agent holds a workspace role, like a person. `agent-default`
 * ("Default for agents") is the reach of an agent nobody gave a role; the
 * `agent-role-backfill` job writes that row for every such agent, so nothing
 * changes (IAM-70). An agent holds a workspace role (`manager`, `member`,
 * custom), never an account role such as `admin` (IAM-71). With `path_access` on,
 * a new agent starts as `member`; with it off, as before, with no role
 * (IAM-72).
 *
 * AD95: an agent's Kortix permissions have two forms, and every reader takes
 * both. Without Drive-style access the key `kortix_permissions` stays the
 * written form: no warning, and every save writes the key (IAM-73). The switch
 * to Drive-style access converts each key into rules of the agent's own set on
 * `kortix` (`policy_sets.kortix`), a save there writes the rules, and the
 * workspace's validation warns about the key (IAM-74).
 *
 * Every name, email and value here is synthetic.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { flow } from '../core/flow';
import type { FlowContext, Principal } from '../core/types';
import { CliSandbox } from '../fixtures/cli';
import { AgentPrincipalsWorld, type AgentSession, assertDenial, git, openWorld } from '../fixtures/agent-principals';
import { asPlatformAdmin } from '../fixtures/enterprise-access';
import { setFeatureAsOperator } from '../fixtures/feature-flags';

const ASSIGNMENTS = '/v1/accounts/:accountId/iam/assignments';
const ASSIGNMENT = '/v1/accounts/:accountId/iam/assignments/:assignmentId';
const ROLES = '/v1/accounts/:accountId/iam/roles';
const ROLE = '/v1/accounts/:accountId/iam/roles/:roleId';
const AGENT_CONFIG = '/v1/workspaces/:projectId/agents/:agentName/config';
const AGENT_GRANTS = '/v1/workspaces/:projectId/agents/:agentName/grants';
const VALIDATE = '/v1/workspaces/:projectId/manifest/validate';
const IMPORT = '/v1/admin/api/projects/:id/config-volume/import';
const FEATURES = '/v1/admin/api/projects/:id/features';
const CONTENT = '/v1/workspaces/:projectId/files/content';
const VERSIONS = '/v1/workspaces/:projectId/config/versions';
const CHANGES = '/v1/workspaces/:projectId/config/changes';
const FILE_CONTENT = '/v1/workspaces/:projectId/files/content';
const DEFAULT_AGENT = '/v1/workspaces/:projectId/default-agent';

type RoleRow = { assignment_id: string; role_key: string; scope_type: string; source: string; object_type: string | null; expires_at: string | null };
type Issue = { path: string; message: string; severity: 'error' | 'warning'; fix?: string };

const fail = (what: string, got: unknown): never => {
  throw new Error(`${what}; got ${typeof got === 'string' ? got : JSON.stringify(got)}`);
};

/** A kortix.yaml whose agents are `blocks` (each one YAML block, indented four spaces), every one with every tool. */
const manifestOf = (name: string, blocks: Record<string, string>): string =>
  `project:\n  name: example-org-${name}\ndefault_agent: kortix\nagents:\n  kortix:\n    tools: "*"\n` +
  Object.entries(blocks).map(([agent, body]) => `  ${agent}:\n    tools: "*"\n${body}`).join('');

/** The role rows (no object grant) the agent's service account holds. */
async function rolesOf(world: AgentPrincipalsWorld, agent: string): Promise<RoleRow[]> {
  const serviceAccountId = await world.serviceAccountId(agent);
  const r = await world.owner.get(ASSIGNMENTS, {
    params: { accountId: world.accountId },
    query: { principal_type: 'service_account', principal_id: serviceAccountId },
  });
  r.status(200);
  return r.json<{ assignments: RoleRow[] }>().assignments.filter((row) => row.object_type === null);
}

/** Give `agent` the workspace role `roleKey`. Returns the assignment id. */
async function giveRole(ctx: FlowContext, world: AgentPrincipalsWorld, by: Principal, agent: string, roleKey: string): Promise<string> {
  const serviceAccountId = await world.serviceAccountId(agent);
  const r = await ctx.client.as(by).post(
    ASSIGNMENTS,
    {
      principal_type: 'service_account',
      principal_id: serviceAccountId,
      role_key: roleKey,
      scope_type: 'project',
      scope_id: world.projectId,
    },
    { params: { accountId: world.accountId } },
  );
  r.status(201);
  return r.json<{ assignment_id: string }>().assignment_id;
}

/** Poll `probe` for up to 20 s: an IAM cache of another API process can hold the old answer for 15 s. */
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

/** The kortix.yaml on the default branch of the flow's local repository. */
async function manifestOnMain(world: AgentPrincipalsWorld): Promise<string> {
  const repo = await world.localRepoPath();
  if (!repo) throw new Error('the project has no local repository');
  return git(['--git-dir', repo, 'show', 'main:kortix.yaml']);
}

const sessionsOf = (s: AgentSession, projectId: string) => s.client.get('/v1/workspaces/:projectId/sessions', { params: { projectId } });
const filesOf = (s: AgentSession, projectId: string) => s.client.get('/v1/workspaces/:projectId/files', { params: { projectId } });
const secretsOf = (s: AgentSession, projectId: string) => s.client.get('/v1/workspaces/:projectId/secrets', { params: { projectId } });
const setSecret = (s: AgentSession, projectId: string, name: string) =>
  s.client.post('/v1/workspaces/:projectId/secrets', { name, value: 'synthetic-value' }, { params: { projectId } });

// ── IAM-70 — an agent with no role keeps its exact Kortix API access ─────────
flow(
  'IAM-70',
  {
    domain: 'iam',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      `GET ${ROLES}`,
      `GET ${ASSIGNMENTS}`,
      `POST ${ASSIGNMENTS}`,
      `DELETE ${ASSIGNMENT}`,
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'GET /v1/workspaces/:projectId/files',
      'GET /v1/workspaces/:projectId/sessions',
      'GET /v1/workspaces/:projectId/secrets',
      'POST /v1/workspaces/:projectId/secrets',
    ],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project({ managedGit: true });
    const world = await AgentPrincipalsWorld.open(ctx, { accountId: team.id, projectId: project.id });
    const p = project.id;
    const given: string[] = [];
    try {
      await ctx.step('GET /iam/roles lists the system role `agent-default` the migration adds: project scope, named "Agent default"', async () => {
        const r = await world.owner.get(ROLES, { params: { accountId: team.id } });
        r.status(200);
        const role = r.json<{ roles: Array<{ key: string; resource_type: string; is_system: boolean; name: string }> }>().roles.find((x) => x.key === 'agent-default');
        if (!role?.is_system || role.resource_type !== 'project' || role.name !== 'Agent default') fail('the agent-default system role', role);
      });

      await ctx.step('commit `auditor` (kortix_permissions [workspace.file.read, workspace.session.read]) and `steward` ("*"); neither holds a role row', async () => {
        await world.writeManifest(manifestOf('iam70', {
          auditor: '    kortix_permissions: [workspace.file.read, workspace.session.read]\n',
          steward: '    kortix_permissions: "*"\n',
        }));
        for (const agent of ['auditor', 'steward']) {
          const rows = await rolesOf(world, agent);
          if (rows.length !== 0) fail(`${agent} holds no role row`, rows);
        }
      });
      const auditor = await world.mintAgentSession({ agent: 'auditor', launcher: ctx.P.OWNER });
      const steward = await world.mintAgentSession({ agent: 'steward', launcher: ctx.P.OWNER });

      const sameAnswers = async (label: string) => {
        (await filesOf(auditor, p)).status(200);
        (await sessionsOf(auditor, p)).status(200);
        assertDenial(await secretsOf(auditor, p), 'agent_scope_insufficient', 'project.secret.read');
        (await setSecret(steward, p, `IAM70_${label}`)).status(200);
      };

      await ctx.step('with no role: auditor reads files and sessions → 200, lists secrets → 403 agent_scope_insufficient; steward sets a secret → 200', async () => {
        await sameAnswers('BEFORE');
      });

      await ctx.step('the backfill row: the owner gives both agents `agent-default` at the workspace → 201 each; the read-back lists it at the workspace', async () => {
        for (const agent of ['auditor', 'steward']) {
          given.push(await giveRole(ctx, world, ctx.P.OWNER, agent, 'agent-default'));
          const rows = await rolesOf(world, agent);
          if (rows.length !== 1 || rows[0]!.role_key !== 'agent-default' || rows[0]!.scope_type !== 'project') fail(`${agent} holds agent-default`, rows);
        }
      });

      await ctx.step('with `agent-default`: the same answers, and the secrets refusal stays agent_scope_insufficient (no role ceiling applies)', async () => {
        await sameAnswers('AFTER');
      });

      await ctx.step('cleanup: the owner revokes both rows → 200; the agents hold no role row again', async () => {
        for (const assignmentId of given.splice(0)) {
          (await world.owner.del(ASSIGNMENT, { params: { accountId: team.id, assignmentId } })).status([200, 204]);
        }
        for (const agent of ['auditor', 'steward']) if ((await rolesOf(world, agent)).length !== 0) fail(`${agent} holds no role row`, agent);
      });
    } finally {
      for (const assignmentId of given) await world.owner.del(ASSIGNMENT, { params: { accountId: team.id, assignmentId } }).catch(() => undefined);
      await world.close();
    }
  },
);

// ── IAM-71 — a manager agent does what a member agent is refused; no agent holds an account role ──
flow(
  'IAM-71',
  {
    domain: 'iam',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      `GET ${ASSIGNMENTS}`,
      `POST ${ASSIGNMENTS}`,
      `DELETE ${ASSIGNMENT}`,
      `POST ${ROLES}`,
      `DELETE ${ROLE}`,
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'GET /v1/workspaces/:projectId/sessions',
      'POST /v1/workspaces/:projectId/secrets',
    ],
  },
  async (ctx) => {
    // Enterprise: custom roles need the rbac entitlement.
    const team = await ctx.fixtures.team({ enterprise: true });
    const project = await team.project({ managedGit: true });
    const world = await AgentPrincipalsWorld.open(ctx, { accountId: team.id, projectId: project.id });
    const p = project.id;
    const given: string[] = [];
    try {
      await ctx.step('commit `boss`, which lists setting secrets and changing roles (kortix_permissions, so a role change runs without asking), and `clerk`, with every Kortix permission (`policy_sets.kortix` Allow on workspace.*)', async () => {
        const every = '    policy_sets:\n      kortix:\n        policies:\n          - { match: "workspace.*", action: always_run }\n';
        const boss = '    kortix_permissions: [workspace.secret.write, workspace.members.manage, workspace.member.super_admin.grant]\n';
        await world.writeManifest(manifestOf('iam71', { boss, clerk: every }));
      });

      await ctx.step('the owner gives boss the workspace role `manager` → 201 and clerk the workspace role `member` → 201; the read-back lists each', async () => {
        given.push(await giveRole(ctx, world, ctx.P.OWNER, 'boss', 'manager'));
        given.push(await giveRole(ctx, world, ctx.P.OWNER, 'clerk', 'member'));
        const boss = await rolesOf(world, 'boss');
        if (boss.length !== 1 || boss[0]!.role_key !== 'manager' || boss[0]!.scope_type !== 'project') fail('boss holds manager at the workspace', boss);
        const clerk = await rolesOf(world, 'clerk');
        if (clerk.length !== 1 || clerk[0]!.role_key !== 'member' || clerk[0]!.scope_type !== 'project') fail('clerk holds member at the workspace', clerk);
      });

      await ctx.step('no agent holds an account role: `admin` and `owner` (scope account) for clerk → 400 each; clerk still holds only member', async () => {
        const serviceAccountId = await world.serviceAccountId('clerk');
        for (const roleKey of ['admin', 'owner']) {
          (await world.owner.post(ASSIGNMENTS, { principal_type: 'service_account', principal_id: serviceAccountId, role_key: roleKey, scope_type: 'account' }, { params: { accountId: team.id } }))
            .status(400);
        }
        const clerk = await rolesOf(world, 'clerk');
        if (clerk.length !== 1 || clerk[0]!.role_key !== 'member') fail('clerk holds only member', clerk);
      });

      const boss = await world.mintAgentSession({ agent: 'boss', launcher: ctx.P.OWNER });
      const clerk = await world.mintAgentSession({ agent: 'clerk', launcher: ctx.P.OWNER });

      await ctx.step('a manager action (set a secret, project.secret.write): boss → 200; clerk → 403 agent_ceiling_insufficient naming project.secret.write', async () => {
        await eventually('boss sets a secret', async () => {
          const r = await setSecret(boss, p, 'IAM71_BOSS');
          return { ok: r.statusCode === 200, detail: `${r.statusCode} ${r.text().slice(0, 200)}` };
        });
        await eventually('clerk is capped by member', async () => {
          const r = await setSecret(clerk, p, 'IAM71_CLERK');
          return { ok: r.statusCode === 403 && r.json<{ code?: string }>().code === 'agent_ceiling_insufficient', detail: `${r.statusCode} ${r.text().slice(0, 200)}` };
        });
        assertDenial(await setSecret(clerk, p, 'IAM71_CLERK'), 'agent_ceiling_insufficient', 'project.secret.write');
      });

      await ctx.step('inside member: clerk lists sessions → 200', async () => {
        (await sessionsOf(clerk, p)).status(200);
      });

      await ctx.step("only a person changes an agent's role: boss (a manager that lists workspace.members.manage and the assignment routes' workspace.member.super_admin.grant) revokes its own manager row, or gives clerk manager → 403 agent_role_person_only each; boss still holds manager, clerk member", async () => {
        const bossRow = given[0]!;
        (await boss.client.del(ASSIGNMENT, { params: { accountId: team.id, assignmentId: bossRow } }))
          .status(403).body().has('$.code', 'agent_role_person_only');
        (await boss.client.post(
          ASSIGNMENTS,
          { principal_type: 'service_account', principal_id: await world.serviceAccountId('clerk'), role_key: 'manager', scope_type: 'project', scope_id: p },
          { params: { accountId: team.id } },
        )).status(403).body().has('$.code', 'agent_role_person_only');
        const bossRoles = await rolesOf(world, 'boss');
        if (bossRoles.length !== 1 || bossRoles[0]!.assignment_id !== bossRow || bossRoles[0]!.role_key !== 'manager') fail('boss still holds its manager row', bossRoles);
        const clerkRoles = await rolesOf(world, 'clerk');
        if (clerkRoles.length !== 1 || clerkRoles[0]!.role_key !== 'member') fail('clerk still holds only member', clerkRoles);
      });

      await ctx.step('without path_access an agent with no role reaches every agent action, so a project manager (who lacks some) cannot leave boss with none: revoking its only row, or granting the same role again with an expiry → 403 grant_exceeds_own_access each, and the row stays without one; giving boss member first (201), then revoking manager → 200; boss holds member', async () => {
        const manager = await team.addMember('member');
        await team.grantProjectRole(p, manager.userId!, 'manager');
        const managerRow = given[0]!;
        (await ctx.client.as(manager).del(ASSIGNMENT, { params: { accountId: team.id, assignmentId: managerRow } }))
          .status(403).body().has('$.code', 'grant_exceeds_own_access');
        (await ctx.client.as(manager).post(
          ASSIGNMENTS,
          { principal_type: 'service_account', principal_id: await world.serviceAccountId('boss'), role_key: 'manager', scope_type: 'project', scope_id: p, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
          { params: { accountId: team.id } },
        )).status(403).body().has('$.code', 'grant_exceeds_own_access');
        const kept = await rolesOf(world, 'boss');
        if (kept.length !== 1 || kept[0]!.assignment_id !== managerRow || kept[0]!.expires_at !== null) fail('boss still holds its manager row, with no expiry', kept);
        given.push(await giveRole(ctx, world, manager, 'boss', 'member'));
        (await ctx.client.as(manager).del(ASSIGNMENT, { params: { accountId: team.id, assignmentId: managerRow } })).status([200, 204]);
        given.splice(given.indexOf(managerRow), 1);
        const bossRoles = await rolesOf(world, 'boss');
        if (bossRoles.length !== 1 || bossRoles[0]!.role_key !== 'member') fail('boss holds only member', bossRoles);
      });

      await ctx.step("deleting a custom role ends its rows: an account admin (who lacks some agent actions) deletes the custom role that is clerk's only role → 403 grant_exceeds_own_access, the role and the row stay; the owner deletes it → 200, and clerk holds no role", async () => {
        const role = (await world.owner.post(ROLES, { key: 'iam71_reader', name: 'iam71_reader', resourceType: 'project', actions: ['project.session.read'] }, { params: { accountId: team.id } }))
          .status(201).json<{ role_id: string }>();
        const custom = (await world.owner.post(
          ASSIGNMENTS,
          { principal_type: 'service_account', principal_id: await world.serviceAccountId('clerk'), role_id: role.role_id, scope_type: 'project', scope_id: p },
          { params: { accountId: team.id } },
        )).status(201).json<{ assignment_id: string }>().assignment_id;
        const memberRow = (await rolesOf(world, 'clerk')).find((row) => row.role_key === 'member')?.assignment_id ?? fail('clerk holds member', await rolesOf(world, 'clerk'));
        (await world.owner.del(ASSIGNMENT, { params: { accountId: team.id, assignmentId: memberRow } })).status([200, 204]);
        given.splice(given.indexOf(memberRow), 1);
        const admin = await team.addMember('admin');
        (await ctx.client.as(admin).del(ROLE, { params: { accountId: team.id, roleId: role.role_id } }))
          .status(403).body().has('$.code', 'grant_exceeds_own_access');
        const held = await rolesOf(world, 'clerk');
        if (held.length !== 1 || held[0]!.assignment_id !== custom) fail('clerk still holds the custom role', held);
        (await world.owner.del(ROLE, { params: { accountId: team.id, roleId: role.role_id } })).status(200);
        if ((await rolesOf(world, 'clerk')).length !== 0) fail('clerk holds no role', await rolesOf(world, 'clerk'));
      });

      await ctx.step('cleanup: the owner revokes the remaining roles → 200; neither agent holds a role row', async () => {
        for (const assignmentId of given.splice(0)) {
          (await world.owner.del(ASSIGNMENT, { params: { accountId: team.id, assignmentId } })).status([200, 204]);
        }
        for (const agent of ['boss', 'clerk']) if ((await rolesOf(world, agent)).length !== 0) fail(`${agent} holds no role row`, agent);
      });
    } finally {
      for (const assignmentId of given) await world.owner.del(ASSIGNMENT, { params: { accountId: team.id, assignmentId } }).catch(() => undefined);
      await world.close();
    }
  },
);

// ── IAM-72 — with path_access on, a new agent is a member ────────────────────
flow(
  'IAM-72',
  {
    domain: 'iam',
    requires: ['database', 'configVolume'],
    timeoutMs: 300_000,
    routes: [
      `POST ${IMPORT}`,
      `PUT ${FEATURES}`,
      `GET ${ASSIGNMENTS}`,
      `POST ${ASSIGNMENTS}`,
      `DELETE ${ASSIGNMENT}`,
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'POST /v1/workspaces/:projectId/config/changes',
      'GET /v1/workspaces/:projectId/secrets',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx);
    const operator = asPlatformAdmin(ctx);
    const cli = new CliSandbox('iam72-owner');
    const at = ['--workspace', project.id];
    const agentFile = (name: string) => ['agents:', `  ${name}:`, '    description: A synthetic agent.', '    tools: "*"', ''].join('\n');
    const push = async (name: string) => {
      mkdirSync(join(cli.cwd, 'cfg', 'agents'), { recursive: true });
      writeFileSync(join(cli.cwd, 'cfg', 'agents', `${name}.yaml`), agentFile(name));
      const r = await cli.run(['config', 'push', 'cfg', '-m', `Add ${name}`, ...at]);
      if (r.exitCode !== 0 || !r.stdout.includes('Saved version')) fail(`kortix config push saves ${name}`, r.all);
    };
    let session: AgentSession | undefined;
    try {
      await ctx.step('a split config (kortix.yaml imports agents/, agents/worker.yaml with every Kortix permission) is committed; a worker session launched by the owner is minted from it; the config is imported; config_volume on, then path_access on → 200 each', async () => {
        await world.commitToMain({
          'kortix.yaml': ['project:', '  name: example-org-iam72', 'default_agent: worker', 'imports:', '  - agents/', ''].join('\n'),
          'agents/worker.yaml': agentFile('worker').replace('    tools: "*"\n', '    tools: "*"\n    kortix_permissions: "*"\n'),
        }, 'ke2e: a split config');
        // Minted while the grant resolves from the git commit; the volume then serves the same config.
        session = await world.mintAgentSession({ agent: 'worker', launcher: ctx.P.OWNER });
        (await operator.post(IMPORT, undefined, { params: { id: project.id } })).status(200).body().has('$.status', 'imported');
        await setFeatureAsOperator(ctx, project.id, 'config_volume', true);
        (await operator.put(FEATURES, { feature: 'path_access', enabled: true }, { params: { id: project.id } })).status(200).body().has('$.enabled', true);
      });

      await ctx.step('the owner logs in to the real CLI and runs kortix config pull cfg → exit 0', async () => {
        const login = await cli.login(await ctx.fixtures.pat({ name: ctx.fixtures.name('cli-iam72') }), { noProject: true });
        if (login.exitCode !== 0) fail('the owner logs in', login.all);
        const pulled = await cli.run(['config', 'pull', 'cfg', ...at]);
        if (pulled.exitCode !== 0) fail('kortix config pull', pulled.all);
      });

      await ctx.step('the owner adds agents/ranger.yaml and runs kortix config push → exit 0, Saved version', async () => {
        await push('ranger');
      });

      await ctx.step("ranger holds one role row: `member` at the workspace, source system; worker, declared before, holds `agent-default`: the switch gave every agent with no role its explicit row", async () => {
        const ranger = await rolesOf(world, 'ranger');
        if (ranger.length !== 1 || ranger[0]!.role_key !== 'member' || ranger[0]!.scope_type !== 'project' || ranger[0]!.source !== 'system') {
          fail('ranger holds member at the workspace, set by Kortix', ranger);
        }
        const worker = await rolesOf(world, 'worker');
        if (worker.length !== 1 || worker[0]!.role_key !== 'agent-default' || worker[0]!.source !== 'system') fail('worker holds agent-default, set by Kortix', worker);
      });

      await ctx.step('fail closed: the worker session lists secrets → 200 (agent-default); a project manager revokes worker\'s agent-default → 200 (it only narrows); worker holds no row, and a worker session lists secrets → 403 agent_ceiling_insufficient naming project.secret.read: no role is member; the manager gives worker agent-default → 403 grant_exceeds_own_access; the owner gives it → 201, and the session lists secrets → 200', async () => {
        const manager = await team.addMember('member');
        await team.grantProjectRole(project.id, manager.userId!, 'manager');
        if (!session) fail('the worker session was minted', null);
        await eventually('worker lists secrets with agent-default', async () => {
          const r = await secretsOf(session!, project.id);
          return { ok: r.statusCode === 200, detail: `${r.statusCode} ${r.text().slice(0, 200)}` };
        });
        const [row] = await rolesOf(world, 'worker');
        (await ctx.client.as(manager).del(ASSIGNMENT, { params: { accountId: world.accountId, assignmentId: row!.assignment_id } })).status([200, 204]);
        const left = await rolesOf(world, 'worker');
        if (left.length !== 0) fail('worker holds no role row', left);
        await eventually('worker is capped by member', async () => {
          const r = await secretsOf(session!, project.id);
          return { ok: r.statusCode === 403 && r.json<{ code?: string }>().code === 'agent_ceiling_insufficient', detail: `${r.statusCode} ${r.text().slice(0, 200)}` };
        });
        assertDenial(await secretsOf(session!, project.id), 'agent_ceiling_insufficient', 'project.secret.read');
        const serviceAccountId = await world.serviceAccountId('worker');
        const body = { principal_type: 'service_account', principal_id: serviceAccountId, role_key: 'agent-default', scope_type: 'project', scope_id: project.id };
        (await ctx.client.as(manager).post(ASSIGNMENTS, body, { params: { accountId: world.accountId } })).status(403).body().has('$.code', 'grant_exceeds_own_access');
        await giveRole(ctx, world, ctx.P.OWNER, 'worker', 'agent-default');
        await eventually('worker has the default reach again', async () => {
          const r = await secretsOf(session!, project.id);
          return { ok: r.statusCode === 200, detail: `${r.statusCode} ${r.text().slice(0, 200)}` };
        });
      });

      await ctx.step('path_access off: the operator resets it → 200; agents/scout.yaml and kortix config push → exit 0; scout holds no role row, as every new agent did before', async () => {
        (await operator.put(FEATURES, { feature: 'path_access', enabled: null }, { params: { id: project.id } })).status(200);
        await push('scout');
        const scout = await rolesOf(world, 'scout');
        if (scout.length !== 0) fail('scout holds no role row', scout);
      });
    } finally {
      await setFeatureAsOperator(ctx, project.id, 'path_access', null).catch(() => undefined);
      cli.dispose();
      await world.close();
    }
  },
);

// ── IAM-73 — without Drive-style access: both forms read, every save writes the key ──
flow(
  'IAM-73',
  {
    domain: 'iam',
    requires: ['database'],
    timeoutMs: 240_000,
    routes: [
      `POST ${VALIDATE}`,
      `GET ${AGENT_CONFIG}`,
      `PUT ${AGENT_CONFIG}`,
      `POST ${AGENT_GRANTS}`,
      `GET ${FILE_CONTENT}`,
      `PUT ${FILE_CONTENT}`,
      `PUT ${DEFAULT_AGENT}`,
      'GET /v1/workspaces/:projectId',
      'PATCH /v1/workspaces/:projectId',
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'GET /v1/workspaces/:projectId/sessions',
      'GET /v1/workspaces/:projectId/triggers',
      'GET /v1/workspaces/:projectId/secrets',
    ],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project({ managedGit: true });
    const world = await AgentPrincipalsWorld.open(ctx, { accountId: team.id, projectId: project.id });
    const p = project.id;
    const sandbox = new CliSandbox('iam73');
    const listForm = manifestOf('iam73', { auditor: '    kortix_permissions: [workspace.session.read]\n' });
    const ruleForm = manifestOf('iam73', {
      auditor: '    policy_sets:\n      kortix:\n        policies:\n          - { match: workspace.session.read, action: always_run }\n          - { match: "workspace.*", action: block }\n',
    });
    const auditorBlock = (text: string) => text.slice(text.indexOf('\n  auditor:'));
    const answers = async (s: AgentSession) => {
      (await sessionsOf(s, p)).status(200);
      const refused = await secretsOf(s, p);
      assertDenial(refused, 'agent_scope_insufficient', 'project.secret.read');
      if (refused.json<{ operation?: string }>().operation !== 'secrets.list') fail('the refusal names secrets.list', refused.text());
    };
    try {
      await ctx.step('POST /manifest/validate on the list form and on the rule form → 200 valid, no issue on auditor', async () => {
        for (const raw of [listForm, ruleForm]) {
          const r = await world.owner.post(VALIDATE, { raw }, { params: { projectId: p } });
          r.status(200).body().has('$.valid', true);
          const issues = r.json<{ issues: Issue[] }>().issues.filter((i) => i.path.startsWith('agents.auditor'));
          if (issues.length !== 0) fail('no issue on auditor', issues);
        }
      });

      await ctx.step('the real CLI: kortix validate --json on each form → exit 0, no issue on auditor; the file is not rewritten', async () => {
        for (const raw of [listForm, ruleForm]) {
          sandbox.writeFile('kortix.yaml', raw);
          const r = await sandbox.run(['validate', '--json', '--no-dockerfile-lint']);
          if (r.exitCode !== 0) fail('exit 0', r.all);
          const issues = (JSON.parse(r.stdout.trim()) as { issues: Issue[] }).issues.filter((i) => i.path.startsWith('agents.auditor'));
          if (issues.length !== 0) fail('no issue on auditor', issues);
          if (sandbox.readFile('kortix.yaml') !== raw) fail('the file unchanged', sandbox.readFile('kortix.yaml'));
        }
      });

      await ctx.step('commit the list form; GET the agent config → kortix_permissions [workspace.session.read]; a session: sessions → 200, secrets → 403 agent_scope_insufficient naming secrets.list', async () => {
        await world.writeManifest(listForm);
        const config = await world.owner.get(AGENT_CONFIG, { params: { projectId: p, agentName: 'auditor' } });
        config.status(200);
        const permissions = config.json<{ block?: { kortix_permissions?: unknown } }>().block?.kortix_permissions;
        if (JSON.stringify(permissions) !== JSON.stringify(['workspace.session.read'])) fail('the permissions read back', permissions);
        await answers(await world.mintAgentSession({ agent: 'auditor', launcher: ctx.P.OWNER }));
      });

      await ctx.step('commit the rule form; GET serves the same kortix_permissions; a new session gets the same answers', async () => {
        await world.writeManifest(ruleForm);
        const config = await world.owner.get(AGENT_CONFIG, { params: { projectId: p, agentName: 'auditor' } });
        if (JSON.stringify(config.status(200).json<{ block?: { kortix_permissions?: unknown } }>().block?.kortix_permissions) !== JSON.stringify(['workspace.session.read'])) {
          fail('the rule form served as kortix_permissions', config.text());
        }
        await answers(await world.mintAgentSession({ agent: 'auditor', launcher: ctx.P.OWNER }));
      });

      await ctx.step('PUT auditor with kortix_permissions [workspace.session.read, workspace.trigger.read] → 200; main holds the key with both, and no policy_sets', async () => {
        const r = await world.owner.put(
          AGENT_CONFIG,
          { kortix_permissions: ['workspace.session.read', 'workspace.trigger.read'] },
          { params: { projectId: p, agentName: 'auditor' }, timeoutMs: 60_000 },
        );
        r.status(200);
        const block = auditorBlock(await manifestOnMain(world));
        if (!/kortix_permissions:\s*\n?\s*-?\s*\[?\s*workspace\.session\.read/.test(block) || !block.includes('workspace.trigger.read')) fail('the key with both permissions', block);
        if (block.includes('policy_sets')) fail('no policy_sets', block);
      });

      await ctx.step('a project manager (no workspace.audit.read, no workspace.token.create) PUTs auditor with either added, or saves kortix.yaml with workspace.audit.read added through the file editor (PUT /files/content) → 403 grant_exceeds_own_access naming it; main is unchanged. workspace.session.list, an agent-only action, is given by a person who lists every session (workspace.members.manage): the manager PUTs it → 200, then without it → 200', async () => {
        const manager = await team.addMember('member');
        await team.grantProjectRole(p, manager.userId!, 'manager');
        const before = await manifestOnMain(world);
        const refused = await ctx.client.as(manager).put(
          AGENT_CONFIG,
          { kortix_permissions: ['workspace.session.read', 'workspace.trigger.read', 'workspace.audit.read'] },
          { params: { projectId: p, agentName: 'auditor' }, timeoutMs: 60_000 },
        );
        refused.status(403).body().has('$.code', 'grant_exceeds_own_access').has('$.action', 'workspace.audit.read');
        // A people-only action is compared like any other: a person-approved run of the agent would use it.
        const peopleOnly = await ctx.client.as(manager).put(
          AGENT_CONFIG,
          { kortix_permissions: ['workspace.session.read', 'workspace.trigger.read', 'workspace.token.create'] },
          { params: { projectId: p, agentName: 'auditor' }, timeoutMs: 60_000 },
        );
        peopleOnly.status(403).body().has('$.code', 'grant_exceeds_own_access').has('$.action', 'workspace.token.create');
        if ((await manifestOnMain(world)) !== before) fail('main is unchanged', 'it moved');
        // The file editor on this git-served workspace commits kortix.yaml to main: the same comparison.
        const read = (await ctx.client.as(manager).get(FILE_CONTENT, { params: { projectId: p }, query: { path: 'kortix.yaml' } }))
          .status(200)
          .json<{ ref: string; content: string; revision: string }>();
        const widened = read.content.replace(/(\n\s*kortix_permissions:\n(\s*)- workspace\.session\.read\n)/, '$1$2- workspace.audit.read\n');
        if (widened === read.content) fail('the editor text gains workspace.audit.read', read.content);
        const edited = await ctx.client.as(manager).put(
          FILE_CONTENT,
          { path: 'kortix.yaml', ref: read.ref, content: widened, expected_revision: read.revision },
          { params: { projectId: p }, timeoutMs: 60_000 },
        );
        edited.status(403).body().has('$.code', 'grant_exceeds_own_access').has('$.action', 'workspace.audit.read');
        if ((await manifestOnMain(world)) !== before) fail('main is unchanged', 'it moved');
        // An agent-only action: no role a person holds carries it, and a person who lists every session may give it.
        (await ctx.client.as(manager).put(
          AGENT_CONFIG,
          { kortix_permissions: ['workspace.session.read', 'workspace.trigger.read', 'workspace.session.list'] },
          { params: { projectId: p, agentName: 'auditor' }, timeoutMs: 60_000 },
        )).status(200);
        if (!auditorBlock(await manifestOnMain(world)).includes('workspace.session.list')) fail('main gives auditor workspace.session.list', 'it does not');
        // What the agent already holds, or what the manager holds, saves.
        (await ctx.client.as(manager).put(
          AGENT_CONFIG,
          { kortix_permissions: ['workspace.session.read', 'workspace.trigger.read'] },
          { params: { projectId: p, agentName: 'auditor' }, timeoutMs: 60_000 },
        )).status(200);
      });

      await ctx.step('"*" gives the agent every action an agent may hold, people-only ones included: an account admin (who lacks some, e.g. workspace.account.delete) PUTs auditor with "*" → 403 grant_exceeds_own_access; main is unchanged', async () => {
        const admin = await team.addMember('admin');
        const before = await manifestOnMain(world);
        const refused = await ctx.client.as(admin).put(AGENT_CONFIG, { kortix_permissions: '*' }, { params: { projectId: p, agentName: 'auditor' }, timeoutMs: 60_000 });
        refused.status(403).body().has('$.code', 'grant_exceeds_own_access');
        if ((await manifestOnMain(world)) !== before) fail('main is unchanged', 'it moved');
      });

      await ctx.step('a project manager cannot leave a default session or every agent with no restriction: the file editor saves kortix.yaml without default_agent, or without the agents map → 403 grant_exceeds_own_access; main is unchanged. The owner PUTs auditor "*" → 200; the manager then points default_agent at auditor (PUT /default-agent) → 403, and again once the owner removed default_agent → 403; the owner removes the agents map → 200', async () => {
        const manager = await team.addMember('member');
        await team.grantProjectRole(p, manager.userId!, 'manager');
        const before = await manifestOnMain(world);
        const read = (await ctx.client.as(manager).get(FILE_CONTENT, { params: { projectId: p }, query: { path: 'kortix.yaml' } }))
          .status(200)
          .json<{ ref: string; content: string; revision: string }>();
        const noDefault = read.content.replace(/^default_agent: kortix\n/m, '');
        const noAgents = noDefault.replace(/^agents:\n(?:[ \t]+.*\n|\n)*/m, '');
        if (noDefault === read.content || noAgents === noDefault || /^agents:/m.test(noAgents)) fail('the editor text loses default_agent, then the agents map', read.content);
        const save = (by: Principal, content: string) =>
          ctx.client.as(by).put(FILE_CONTENT, { path: 'kortix.yaml', ref: read.ref, content, expected_revision: read.revision }, { params: { projectId: p }, timeoutMs: 60_000 });
        for (const content of [noDefault, noAgents]) {
          (await save(manager, content)).status(403).body().has('$.code', 'grant_exceeds_own_access');
        }
        if ((await manifestOnMain(world)) !== before) fail('main is unchanged', 'it moved');
        // The owner holds every action an agent may hold. `workspace.session.list` is an agent's action: a
        // person who lists every session (`workspace.members.manage`) may give it.
        (await world.owner.put(AGENT_CONFIG, { kortix_permissions: '*' }, { params: { projectId: p, agentName: 'auditor' }, timeoutMs: 60_000 })).status(200);
        const widened = await manifestOnMain(world);
        // The agent route's own commit on git: a default session would gain every action of auditor.
        (await ctx.client.as(manager).put(DEFAULT_AGENT, { agent: 'auditor' }, { params: { projectId: p }, timeoutMs: 60_000 }))
          .status(403).body().has('$.code', 'grant_exceeds_own_access');
        if ((await manifestOnMain(world)) !== widened) fail('main is unchanged', 'it moved');
        const ownerSaves = async (edit: (text: string) => string) => {
          const now = (await world.owner.get(FILE_CONTENT, { params: { projectId: p }, query: { path: 'kortix.yaml' } })).status(200).json<{ ref: string; content: string; revision: string }>();
          (await world.owner.put(FILE_CONTENT, { path: 'kortix.yaml', ref: now.ref, content: edit(now.content), expected_revision: now.revision }, { params: { projectId: p }, timeoutMs: 60_000 }))
            .status(200);
        };
        // With no default_agent, naming auditor moves every default session onto its grant.
        await ownerSaves((text) => text.replace(/^default_agent: kortix\n/m, ''));
        const unnamed = await manifestOnMain(world);
        (await ctx.client.as(manager).put(DEFAULT_AGENT, { agent: 'auditor' }, { params: { projectId: p }, timeoutMs: 60_000 }))
          .status(403).body().has('$.code', 'grant_exceeds_own_access');
        if ((await manifestOnMain(world)) !== unnamed) fail('main is unchanged', 'it moved');
        await ownerSaves((text) => text.replace(/^agents:\n(?:[ \t]+.*\n|\n)*/m, ''));
        if (/^agents:/m.test(await manifestOnMain(world))) fail('main holds no agents map', 'it still does');
        await world.writeManifest(before, 'iam73: restore the agents');
      });

      await ctx.step('a project manager cannot turn on My Kortix (every agent action) or make another manifest the root: the file editor saves kortix.yaml with builtin_agents.my_kortix: true → 403 grant_exceeds_own_access; a kortix.yaml that gives auditor workspace.audit.read saves to branch iam73-side (200) and to alt/kortix.yaml, but PATCH default_branch iam73-side, or manifest_path alt/kortix.yaml → 403 grant_exceeds_own_access naming workspace.audit.read; the workspace still serves main:kortix.yaml. The owner PATCHes default_branch iam73-side → 200, and back → 200', async () => {
        const manager = await team.addMember('member');
        await team.grantProjectRole(p, manager.userId!, 'manager');
        // The text and blob id of main:kortix.yaml from the repository itself: the fixture just pushed it.
        const before = await manifestOnMain(world);
        const repo = await world.localRepoPath();
        if (!repo) fail('the project has a local repository', repo);
        const read = { ref: 'main', content: before, revision: (await git(['--git-dir', repo!, 'rev-parse', 'main:kortix.yaml'])).trim() };
        const save = (content: string, ref = read.ref, revision = read.revision) =>
          ctx.client.as(manager).put(FILE_CONTENT, { path: 'kortix.yaml', ref, content, expected_revision: revision }, { params: { projectId: p }, timeoutMs: 60_000 });
        const myKortixOn = await save(`builtin_agents:\n  my_kortix: true\n${read.content}`);
        myKortixOn.status(403).body().has('$.code', 'grant_exceeds_own_access');
        if (!myKortixOn.text().includes('My Kortix')) fail('the refusal names My Kortix', myKortixOn.text());
        if ((await manifestOnMain(world)) !== before) fail('main is unchanged', 'it moved');

        const widened = read.content.replace(/(\n\s*kortix_permissions:\n(\s*)- workspace\.session\.read\n)/, '$1$2- workspace.audit.read\n');
        if (widened === read.content) fail('the editor text gains workspace.audit.read', read.content);
        await git(['--git-dir', repo!, 'branch', 'iam73-side', 'main']);
        (await save(widened, 'iam73-side')).status(200);
        await world.commitToMain({ 'alt/kortix.yaml': widened }, 'iam73: a file the manifest does not reach');
        const settings = (by: Principal, body: Record<string, string>) =>
          ctx.client.as(by).patch('/v1/workspaces/:projectId', body, { params: { projectId: p }, timeoutMs: 60_000 });
        for (const body of [{ default_branch: 'iam73-side' }, { manifest_path: 'alt/kortix.yaml' }] as Record<string, string>[]) {
          (await settings(manager, body)).status(403).body().has('$.code', 'grant_exceeds_own_access').has('$.action', 'workspace.audit.read');
        }
        (await world.owner.get('/v1/workspaces/:projectId', { params: { projectId: p } }))
          .status(200).body().has('$.default_branch', 'main').has('$.manifest_path', 'kortix.yaml');
        (await settings(ctx.P.OWNER, { default_branch: 'iam73-side' })).status(200).body().has('$.default_branch', 'iam73-side');
        (await settings(ctx.P.OWNER, { default_branch: 'main' })).status(200).body().has('$.default_branch', 'main');
      });

      await ctx.step('POST /agents/auditor/grants {kind: kortix_permissions, item: workspace.agent.read} → 200; the key on main gains it', async () => {
        (await world.owner.post(AGENT_GRANTS, { kind: 'kortix_permissions', item: 'workspace.agent.read' }, { params: { projectId: p, agentName: 'auditor' }, timeoutMs: 60_000 })).status(200);
        const block = auditorBlock(await manifestOnMain(world));
        if (!block.includes('kortix_permissions') || !block.includes('workspace.agent.read') || block.includes('policy_sets')) fail('the key gains workspace.agent.read', block);
      });

      await ctx.step('a people-only permission is refused: grants {item: workspace.token.create} → 409 agent_human_only_action; main is unchanged', async () => {
        const before = await manifestOnMain(world);
        (await world.owner.post(AGENT_GRANTS, { kind: 'kortix_permissions', item: 'workspace.token.create' }, { params: { projectId: p, agentName: 'auditor' } }))
          .status(409).body().has('$.code', 'agent_human_only_action');
        if ((await manifestOnMain(world)) !== before) fail('main is unchanged', 'it moved');
      });

      await ctx.step("the saved key decides: auditor's next session lists sessions and triggers → 200, secrets → 403 agent_scope_insufficient", async () => {
        await world.adoptManifestHead();
        const s = await world.mintAgentSession({ agent: 'auditor', launcher: ctx.P.OWNER });
        (await sessionsOf(s, p)).status(200);
        (await s.client.get('/v1/workspaces/:projectId/triggers', { params: { projectId: p } })).status(200);
        assertDenial(await secretsOf(s, p), 'agent_scope_insufficient', 'project.secret.read');
      });
    } finally {
      sandbox.dispose();
      await world.close();
    }
  },
);

// ── IAM-74 — with Drive-style access: the switch converts, a save writes policy_sets.kortix ──
flow(
  'IAM-74',
  {
    domain: 'iam',
    requires: ['database', 'configVolume'],
    timeoutMs: 300_000,
    routes: [
      `POST ${IMPORT}`,
      `PUT ${FEATURES}`,
      `GET ${CONTENT}`,
      `GET ${VERSIONS}`,
      `POST ${CHANGES}`,
      `POST ${VALIDATE}`,
      `PUT ${AGENT_CONFIG}`,
      `POST ${AGENT_GRANTS}`,
      'GET /v1/accounts/:accountId/iam/agent-identities',
      'GET /v1/connectors/workspaces/:projectId/catalog',
      'GET /v1/workspaces/:projectId/sessions',
      'GET /v1/workspaces/:projectId/triggers',
      'GET /v1/workspaces/:projectId/secrets',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx);
    const operator = asPlatformAdmin(ctx);
    const p = project.id;
    const fileAtHead = async (path: string) => (await world.owner.get(CONTENT, { params: { projectId: p }, query: { path } })).status(200).json<{ content: string }>().content;
    const agentFile = (name: string, body: string) => ['agents:', `  ${name}:`, '    description: A synthetic agent.', '    tools: "*"', body].join('\n');
    const rulesOf = (text: string) => [...text.matchAll(/match: "?(workspace\.[a-z.*]+)"?,?\s*\n?\s*action: (always_run|block)/g)].map((m) => `${m[1]} ${m[2]}`);
    try {
      await ctx.step('a split config (auditor: kortix_permissions [workspace.session.read]; worker: "*") is committed and imported; config_volume on, then path_access on → 200 each', async () => {
        await world.commitToMain({
          'kortix.yaml': ['project:', '  name: example-org-iam74', 'default_agent: worker', 'imports:', '  - agents/', ''].join('\n'),
          'agents/worker.yaml': agentFile('worker', '    kortix_permissions: "*"\n'),
          'agents/auditor.yaml': agentFile('auditor', '    kortix_permissions: [workspace.session.read]\n'),
        }, 'ke2e: a split config with Kortix permissions');
        (await operator.post(IMPORT, undefined, { params: { id: p } })).status(200).body().has('$.status', 'imported');
        await setFeatureAsOperator(ctx, p, 'config_volume', true);
        (await operator.put(FEATURES, { feature: 'path_access', enabled: true }, { params: { id: p } })).status(200).body().has('$.enabled', true);
      });

      await ctx.step('the switch converted each key in the head version: auditor holds Allow workspace.session.read then Block workspace.*, worker Allow workspace.*, and neither file holds kortix_permissions', async () => {
        const auditor = await fileAtHead('agents/auditor.yaml');
        const worker = await fileAtHead('agents/worker.yaml');
        if (auditor.includes('kortix_permissions') || worker.includes('kortix_permissions')) fail('no kortix_permissions key', { auditor, worker });
        if (JSON.stringify(rulesOf(auditor)) !== JSON.stringify(['workspace.session.read always_run', 'workspace.* block'])) fail("auditor's rules", auditor);
        if (JSON.stringify(rulesOf(worker)) !== JSON.stringify(['workspace.* always_run'])) fail("worker's rules", worker);
      });

      await ctx.step('POST /manifest/validate with an agent that still holds the key → 200 valid, one warning at agents.auditor.kortix_permissions, fix agent-kortix-permissions', async () => {
        const raw = manifestOf('iam74', { auditor: '    kortix_permissions: [workspace.session.read]\n' });
        const r = await world.owner.post(VALIDATE, { raw }, { params: { projectId: p } });
        r.status(200).body().has('$.valid', true);
        const issues = r.json<{ issues: Issue[] }>().issues.filter((i) => i.path.startsWith('agents.auditor'));
        if (issues.length !== 1 || issues[0]!.severity !== 'warning' || issues[0]!.fix !== 'agent-kortix-permissions' || issues[0]!.path !== 'agents.auditor.kortix_permissions') {
          fail('one warning on the key', issues);
        }
      });

      await ctx.step('PUT auditor with kortix_permissions [workspace.session.read, workspace.trigger.read] → 200; its file holds one Allow rule each, then Block workspace.*, and no key', async () => {
        (await world.owner.put(
          AGENT_CONFIG,
          { kortix_permissions: ['workspace.session.read', 'workspace.trigger.read'] },
          { params: { projectId: p, agentName: 'auditor' }, timeoutMs: 60_000 },
        )).status(200);
        const auditor = await fileAtHead('agents/auditor.yaml');
        if (auditor.includes('kortix_permissions')) fail('no kortix_permissions key', auditor);
        const rules = rulesOf(auditor);
        if (JSON.stringify(rules) !== JSON.stringify(['workspace.session.read always_run', 'workspace.trigger.read always_run', 'workspace.* block'])) fail('the rules in order', auditor);
      });

      await ctx.step('POST /agents/auditor/grants {kind: kortix_permissions, item: workspace.agent.read} → 200; its Allow rule lands before the Block rule', async () => {
        (await world.owner.post(AGENT_GRANTS, { kind: 'kortix_permissions', item: 'workspace.agent.read' }, { params: { projectId: p, agentName: 'auditor' }, timeoutMs: 60_000 })).status(200);
        const auditor = await fileAtHead('agents/auditor.yaml');
        const rules = rulesOf(auditor);
        if (!rules.includes('workspace.agent.read always_run') || rules.at(-1) !== 'workspace.* block' || auditor.includes('kortix_permissions')) fail('the new Allow rule before the Block rule', auditor);
      });

      await ctx.step("a project manager saves auditor's file through POST /config/changes with an Allow rule for workspace.audit.read, which a manager does not hold → 403 grant_exceeds_own_access naming it; the head does not move", async () => {
        const manager = await team.addMember('member');
        await team.grantProjectRole(p, manager.userId!, 'manager');
        const head = (await world.owner.get(VERSIONS, { params: { projectId: p }, query: { limit: 1 } })).status(200).json<{ head: string }>().head;
        const before = await fileAtHead('agents/auditor.yaml');
        const widened = before.replace(/(\n(\s*)- match: "?workspace\.\*"?)/, '\n$2- match: workspace.audit.read\n$2  action: always_run$1');
        if (widened === before) fail('the file gains an Allow rule', before);
        const refused = await ctx.client.as(manager).post(
          CHANGES,
          { files: [{ path: 'agents/auditor.yaml', content: widened }], removes: [], base: head, message: 'ke2e: widen auditor' },
          { params: { projectId: p }, timeoutMs: 60_000 },
        );
        refused.status(403).body().has('$.code', 'grant_exceeds_own_access').has('$.action', 'workspace.audit.read');
        if ((await fileAtHead('agents/auditor.yaml')) !== before) fail('the file is unchanged', 'it moved');
      });

      await ctx.step('a people-only permission is refused: grants {item: workspace.token.create} → 409 agent_human_only_action; the file does not move', async () => {
        const before = await fileAtHead('agents/auditor.yaml');
        (await world.owner.post(AGENT_GRANTS, { kind: 'kortix_permissions', item: 'workspace.token.create' }, { params: { projectId: p, agentName: 'auditor' } }))
          .status(409).body().has('$.code', 'agent_human_only_action');
        if ((await fileAtHead('agents/auditor.yaml')) !== before) fail('the file is unchanged', 'it moved');
      });

      await ctx.step("the saved rules decide: auditor's next session lists sessions and triggers → 200, secrets → 403 agent_scope_insufficient", async () => {
        // The workspace is served from its config volume: the grant resolves at the head version, not at git.
        world.adoptManifestVersion((await world.owner.get(VERSIONS, { params: { projectId: p }, query: { limit: 1 } })).status(200).json<{ head: string }>().head);
        const s = await world.mintAgentSession({ agent: 'auditor', launcher: ctx.P.OWNER });
        (await sessionsOf(s, p)).status(200);
        (await s.client.get('/v1/workspaces/:projectId/triggers', { params: { projectId: p } })).status(200);
        assertDenial(await secretsOf(s, p), 'agent_scope_insufficient', 'project.secret.read');
      });
    } finally {
      await setFeatureAsOperator(ctx, p, 'path_access', null).catch(() => undefined);
      await world.close();
    }
  },
);
