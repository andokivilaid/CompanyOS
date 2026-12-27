/**
 * Sharing a config tree path while `path_access` is on (Drive-style Access
 * Plan A2.5). Maps to spec §10b (DRIVE-8). The operator imports a split
 * config, turns `config_volume` on, then `path_access` on (which seeds each
 * agent's config grants). The owner shares `/Config/agents/scout.yaml` with a person
 * at read, with the agent `worker` at write and with a second person at
 * write; the share reads back with the role rule as general access. A person
 * who writes the file but does not manage it cannot share it.
 *
 * DRIVE-10 (A2.12): the switch stores general access per top folder; the
 * owner sets everyone in the workspace to write on `/Config/agents` with the real
 * CLI, a member saves an edit with `kortix config push`, a new agent from
 * them is a suggestion until everyone manages `/Config/agents` (decided: AD44), and
 * then it saves and pulls back. General access reaches only the agents the
 * member may use (decided: AD45). Every fixture is synthetic.
 *
 * DRIVE-12 (A8.1, AD12): what an agent's session reaches in Files is what is
 * shared with the agent, whoever started the session, and it saves config in
 * Files under the rule that `kortix config push` follows.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { flow } from '../core/flow';
import { waitForStatus } from '../core/poll';
import { openWorld } from '../fixtures/agent-principals';
import { CliSandbox } from '../fixtures/cli';
import { makeFilesFolder } from '../fixtures/drive-folder';
import { asPlatformAdmin } from '../fixtures/enterprise-access';
import { setFeatureAsOperator } from '../fixtures/feature-flags';

const IMPORT = '/v1/admin/api/projects/:id/config-volume/import';
const FEATURES = '/v1/admin/api/projects/:id/features';
const ACCESS = '/v1/drives/:driveId/access';
const GRANT = '/v1/drives/:driveId/access/:grantId';

/** A split config: the root imports `agents/`; two agents, one file each. */
const SHARE_START: Record<string, string> = {
  'kortix.yaml': ['project:', '  name: example-org-share', 'default_agent: worker', 'imports:', '  - agents/', ''].join('\n'),
  'agents/worker.yaml': ['agents:', '  worker:', '    description: The sessions agent.', '    tools: "*"', '    kortix_permissions: [project.read, project.file.read]', ''].join('\n'),
  'agents/scout.yaml': ['agents:', '  scout:', '    description: Finds sources.', '    tools: "*"', '    kortix_permissions: [project.read]', ''].join('\n'),
};

type Grant = { grantId: string; path: string; inherited: boolean; principalType: string; principalId: string; label: string; level: string };
type General = { grantId: string; path: string; inherited: boolean; principalType: 'workspace' | 'role'; principalId: string | null; label: string; level: string; source: string };
type Access = { path: string; access: string; grantable: boolean; grants: Grant[]; generalAccess?: { action: string; level: string; others: string }; general?: General[] };

const fail = (what: string, got: unknown): never => {
  throw new Error(`${what}; got ${typeof got === 'string' ? got : JSON.stringify(got)}`);
};

flow(
  'DRIVE-8',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 180_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, 'GET /v1/drives', `GET ${ACCESS}`, `PUT ${ACCESS}`, `DELETE ${GRANT}`],
  },
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx);
    const operator = asPlatformAdmin(ctx);
    const owner = ctx.client.as(ctx.P.OWNER);
    const reader = await team.addMember('member');
    const writer = await team.addMember('member');
    for (const p of [reader, writer]) await team.grantProjectRole(project.id, p.userId!, 'user');
    let driveId = '';
    const listFiles = { query: { projectId: project.id } };
    const path = '/Config/agents/scout.yaml';
    const accessOf = async (as: typeof owner, at = path) => (await as.get(ACCESS, { params: { driveId }, query: { path: at } })).status(200).json<Access>();
    let readerGrant = '';
    try {
      await ctx.step('the config (kortix.yaml importing agents/, agents/worker.yaml, agents/scout.yaml) is committed to main', async () => {
        await world.commitToMain(SHARE_START, 'ke2e: a split config to share');
      });

      await ctx.step('the operator imports it, turns config_volume on, then path_access on → 200 each', async () => {
        (await operator.post(IMPORT, undefined, { params: { id: project.id } })).status(200).body().has('$.status', 'imported');
        await setFeatureAsOperator(ctx, project.id, 'config_volume', true);
        (await operator.put(FEATURES, { feature: 'path_access', enabled: true }, { params: { id: project.id } })).status(200).body().has('$.enabled', true);
      });

      await ctx.step('OWNER opens Files → the project drive; both members reach it', async () => {
        driveId = (await owner.get('/v1/drives', listFiles)).status(200).json<{ drives: Array<{ driveId: string }> }>().drives[0]!.driveId;
        // Each API process caches membership for up to 15 s.
        for (const p of [reader, writer]) await waitForStatus(() => ctx.client.as(p).get('/v1/drives', listFiles), 200);
      });

      await ctx.step(`OWNER shares ${path} with a person at read, the agent worker at write and a second person at write → 200 {grantId} each`, async () => {
        const share = async (principalType: string, principalId: string, level: string) => {
          const r = (await owner.put(ACCESS, { path, principalType, principalId, level }, { params: { driveId } })).status(200);
          const { grantId } = r.json<{ grantId: string }>();
          if (!grantId) fail('a grant id', r.json());
          return grantId;
        };
        readerGrant = await share('user', reader.userId!, 'read');
        await share('agent', 'worker', 'write');
        await share('user', writer.userId!, 'write');
      });

      await ctx.step(`OWNER reads ${path}'s access → manage; the three shares on the file; general access: project.agent.write manages, everyone else reads`, async () => {
        const access = await accessOf(owner);
        if (access.access !== 'manage' || !access.grantable) fail('the owner manages and may share', access);
        const g = access.generalAccess;
        if (g?.action !== 'project.agent.write' || g.level !== 'manage' || g.others !== 'read') fail('the role rule as general access', g);
        const own = access.grants
          .filter((x) => x.path === path && x.label !== 'scout')
          .map((x) => `${x.principalType}:${x.principalType === 'agent' ? x.label : x.principalId}:${x.level}`)
          .sort();
        const want = [`agent:worker:write`, `user:${reader.userId}:read`, `user:${writer.userId}:write`].sort();
        if (JSON.stringify(own) !== JSON.stringify(want)) fail(`the shares ${want.join(', ')}`, own);
        if (!access.grants.some((x) => x.path === path && x.grantId === readerGrant)) fail('the read grant by its id', access.grants);
      });

      await ctx.step(`the person with write reads ${path} at write and cannot share it → 403; the reader's grant stays read`, async () => {
        const asWriter = ctx.client.as(writer);
        const mine = await accessOf(asWriter);
        if (mine.access !== 'write') fail('the writer reads it at write', mine.access);
        (await asWriter.put(ACCESS, { path, principalType: 'user', principalId: reader.userId!, level: 'write' }, { params: { driveId } })).status(403);
        (await asWriter.del(GRANT, { params: { driveId, grantId: readerGrant } })).status(403);
        const kept = (await accessOf(owner)).grants.find((x) => x.grantId === readerGrant);
        if (kept?.level !== 'read') fail("the reader's grant is still read", kept);
      });

      await ctx.step('a path the config does not hold → 404; ANON → 401', async () => {
        (await owner.put(ACCESS, { path: '/Config/agents/nobody.yaml', principalType: 'user', principalId: reader.userId!, level: 'read' }, { params: { driveId } })).status(404);
        (await ctx.client.as(ctx.P.ANON).get(ACCESS, { params: { driveId }, query: { path } })).status(401);
      });

      await ctx.step("OWNER removes the reader's grant → 204; the access no longer lists it", async () => {
        (await owner.del(GRANT, { params: { driveId, grantId: readerGrant } })).status(204);
        if ((await accessOf(owner)).grants.some((x) => x.grantId === readerGrant)) fail('the grant is gone', readerGrant);
      });
    } finally {
      await setFeatureAsOperator(ctx, project.id, 'path_access', null).catch(() => undefined);
      await world.close();
    }
  },
);

const VERSIONS = '/v1/workspaces/:projectId/config/versions';

/** A new agent file, synthetic. */
const newAgent = (name: string) => ['agents:', `  ${name}:`, '    description: Made by a member.', '    tools: "*"', '    kortix_permissions: [project.read]', ''].join('\n');

flow(
  'DRIVE-10',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 300_000,
    routes: [
      `POST ${IMPORT}`,
      `PUT ${FEATURES}`,
      'GET /v1/drives',
      `GET ${ACCESS}`,
      `PUT ${ACCESS}`,
      `GET ${VERSIONS}`,
      'POST /v1/workspaces/:projectId/config/changes',
      'POST /v1/accounts/:accountId/iam/assignments',
      'DELETE /v1/accounts/:accountId/iam/assignments/:assignmentId',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx);
    const owner = ctx.client.as(ctx.P.OWNER);
    // Decided behavior (AD45): general access on /Config/agents reaches only the agents a person may use. An agent is closed
    // to a member until an IAM grant names them (object policy `agent`: closed), so the member uses `scout` through one.
    const useAgent = async (userId: string, agent: string) =>
      (
        await owner.post(
          '/v1/accounts/:accountId/iam/assignments',
          { principal_type: 'user', principal_id: userId, role_key: 'agent-user', scope_type: 'project', scope_id: project.id, object_type: 'agent', object_id: agent },
          { params: { accountId: team.id } },
        )
      ).status(201);
    const operator = asPlatformAdmin(ctx);
    const at = ['--workspace', project.id];
    const ownerCli = new CliSandbox('drive10-owner');
    const memberCli = new CliSandbox('drive10-member');
    const head = async () => (await owner.get(VERSIONS, { params: { projectId: project.id }, query: { limit: 1 } })).status(200).json<{ head: string }>().head;
    let driveId = '';
    const accessOf = async (as: typeof owner, path: string) => (await as.get(ACCESS, { params: { driveId }, query: { path } })).status(200).json<Access>();
    const row = (access: Access, who: 'workspace' | 'role', path = '/Config/agents') => access.general?.find((r) => r.principalType === who && r.path === path);
    try {
      const member = await team.addMember('member');
      await team.grantProjectRole(project.id, member.userId!, 'member');
      // A project Manager: project.members.manage, and write (not manage) on /Config/skills and /Config.
      const manager = await team.addMember('member');
      await team.grantProjectRole(project.id, manager.userId!, 'manager');

      await ctx.step('the split config is committed and imported; config_volume on, then path_access on (the switch stores general access) → 200 each; OWNER gives the member the agent scout (IAM agent-user grant: decided, AD45, general access reaches only the agents a person may use) → 201', async () => {
        await world.commitToMain(SHARE_START, 'ke2e: a split config for general access');
        (await operator.post(IMPORT, undefined, { params: { id: project.id } })).status(200).body().has('$.status', 'imported');
        await setFeatureAsOperator(ctx, project.id, 'config_volume', true);
        (await operator.put(FEATURES, { feature: 'path_access', enabled: true }, { params: { id: project.id } })).status(200).body().has('$.enabled', true);
        await useAgent(member.userId!, 'scout');
      });

      await ctx.step('OWNER and a member (project role member only) log in to the CLI; both reach the project drive', async () => {
        const ownerLogin = await ownerCli.login(await ctx.fixtures.pat({ name: ctx.fixtures.name('cli-drive10') }), { noProject: true });
        if (ownerLogin.exitCode !== 0) fail('OWNER logs in', ownerLogin.all);
        const minted = (await ctx.client.as(member).post('/v1/accounts/tokens', { name: ctx.fixtures.name('cli-drive10-member') })).status([200, 201]);
        const token = minted.json<{ secret_key?: string; id?: string; token_id?: string }>();
        const tokenId = token.id ?? token.token_id;
        if (tokenId) world.tokens.push(tokenId);
        const memberLogin = await memberCli.login(token.secret_key ?? fail('a member token', token), { noProject: true });
        if (memberLogin.exitCode !== 0) fail('the member logs in', memberLogin.all);
        driveId = (await owner.get('/v1/drives', { query: { projectId: project.id } })).status(200).json<{ drives: Array<{ driveId: string }> }>().drives[0]!.driveId;
        // Each API process caches membership for up to 15 s.
        await waitForStatus(() => ctx.client.as(member).get('/v1/drives', { query: { projectId: project.id } }), 200);
      });

      await ctx.step('GET access /Config/agents → general: everyone in the workspace reads (seed), the Manager role manages (seed); the member reads /Config/agents and cannot open /Config', async () => {
        const access = await accessOf(owner, '/Config/agents');
        const everyone = row(access, 'workspace');
        if (everyone?.level !== 'read' || everyone.source !== 'seed' || everyone.principalId !== null || everyone.label !== 'Everyone in the workspace') fail('everyone reads /Config/agents, seeded', access.general);
        const manager = row(access, 'role');
        if (manager?.level !== 'manage' || manager.source !== 'seed' || manager.label !== 'Manager') fail('the Manager role manages /Config/agents, seeded', access.general);
        if ((await accessOf(ctx.client.as(member), '/Config/agents')).access !== 'read') fail('the member reads /Config/agents', null);
        (await ctx.client.as(member).get(ACCESS, { params: { driveId }, query: { path: '/Config/kortix.yaml' } })).status(404);
      });

      await ctx.step("the member's kortix drive share /Config/agents --everyone --write → exit 1: setting general access needs manage", async () => {
        const r = await memberCli.run(['drive', 'share', '/Config/agents', '--everyone', '--write', ...at]);
        if (r.exitCode !== 1 || !r.stderr.includes('You need manage on /Config/agents to share it.')) fail('the refusal', r.all);
      });

      await ctx.step("OWNER's kortix drive share /Config/agents --everyone --write → exit 0; kortix drive access /Config/agents lists everyone at write (manual)", async () => {
        const r = await ownerCli.run(['drive', 'share', '/Config/agents', '--everyone', '--write', ...at]);
        if (r.exitCode !== 0 || !r.stdout.includes('Shared /Config/agents with everyone in the workspace (write)')) fail('the general access write', r.all);
        const everyone = row(await accessOf(owner, '/Config/agents'), 'workspace');
        if (everyone?.level !== 'write' || everyone.source !== 'manual') fail('everyone writes /Config/agents, set by a person', everyone);
        const listed = await ownerCli.run(['drive', 'access', '/Config/agents', ...at]);
        const lines = listed.stdout.split('\n').map((line) => line.trim());
        if (!lines.some((line) => /^everyone\s+Everyone in the workspace\s+write\s+\S+$/.test(line))) fail('kortix drive access lists it', listed.all);
        if ((await accessOf(ctx.client.as(member), '/Config/agents/scout.yaml')).access !== 'write') fail('the member writes /Config/agents/scout.yaml', null);
      });

      let saved = '';
      await ctx.step("the member's kortix config pull, an edit of scout's description and kortix config push → exit 0: saved as a new version (write saves it)", async () => {
        const pulled = await memberCli.run(['config', 'pull', 'cfg', ...at]);
        if (pulled.exitCode !== 0) fail('the member pulls', pulled.all);
        const file = join(memberCli.cwd, 'cfg', 'agents', 'scout.yaml');
        writeFileSync(file, readFileSync(file, 'utf8').replace('Finds sources.', 'Finds sources, edited by a member.'));
        const before = await head();
        const r = await memberCli.run(['config', 'push', 'cfg', ...at]);
        if (r.exitCode !== 0 || !r.stdout.includes('Saved version')) fail('the push saves', r.all);
        saved = await head();
        if (saved === before) fail('the head moved', saved);
      });

      await ctx.step("the member adds agents/helper.yaml and runs kortix config push → exit 3: decided (AD44), creating an agent needs manage, so with write it is a suggestion a manager accepts; the head is unchanged", async () => {
        writeFileSync(join(memberCli.cwd, 'cfg', 'agents', 'helper.yaml'), newAgent('helper'));
        const r = await memberCli.run(['config', 'push', 'cfg', ...at]);
        if (r.exitCode !== 3 || !r.stdout.includes('Nothing was saved yet')) fail('held as a suggestion', r.all);
        if ((await head()) !== saved) fail('the head is unchanged', await head());
        rmSync(join(memberCli.cwd, 'cfg', 'agents', 'helper.yaml'));
      });

      await ctx.step("OWNER's kortix drive share /Config/agents --everyone --level manage → exit 0; the member's new agents/maker.yaml and kortix config push → exit 0, saved", async () => {
        const r = await ownerCli.run(['drive', 'share', '/Config/agents', '--everyone', '--level', 'manage', ...at]);
        if (r.exitCode !== 0 || !r.stdout.includes('Shared /Config/agents with everyone in the workspace (manage)')) fail('the general access write', r.all);
        writeFileSync(join(memberCli.cwd, 'cfg', 'agents', 'maker.yaml'), newAgent('maker'));
        const pushed = await memberCli.run(['config', 'push', 'cfg', ...at]);
        if (pushed.exitCode !== 0 || !pushed.stdout.includes('Saved version')) fail('the new agent saves', pushed.all);
      });

      await ctx.step("the member's kortix config pull into a fresh folder → exit 0: agents/maker.yaml is the member's file (the save gave its author a manage grant on it, which opens the agent IAM closes to a member: AD45)", async () => {
        const pulled = await memberCli.run(['config', 'pull', 'back', ...at]);
        if (pulled.exitCode !== 0) fail('the member pulls', pulled.all);
        const file = join(memberCli.cwd, 'back', 'agents', 'maker.yaml');
        if (!existsSync(file) || readFileSync(file, 'utf8') !== newAgent('maker')) fail('the pulled agents/maker.yaml', existsSync(file) ? readFileSync(file, 'utf8') : 'missing');
      });

      await ctx.step("OWNER's kortix drive share /Config/skills --role manager --level read → exit 0; GET access /Config/skills lists the Manager role at read (manual)", async () => {
        const r = await ownerCli.run(['drive', 'share', '/Config/skills', '--role', 'manager', '--level', 'read', ...at]);
        if (r.exitCode !== 0 || !r.stdout.includes('Shared /Config/skills with role manager (read)')) fail('the role row', r.all);
        const manager = row(await accessOf(owner, '/Config/skills'), 'role', '/Config/skills');
        if (manager?.level !== 'read' || manager.source !== 'manual' || manager.label !== 'Manager') fail('the Manager role reads /Config/skills', manager);
        // A role row is set on a top folder only.
        (await owner.put(ACCESS, { path: '/Config/agents/scout.yaml', principalType: 'role', principalId: 'manager', level: 'read' }, { params: { driveId } })).status(400).body().has('$.code', 'general_role_top_folder_only');
      });

      await ctx.step("a project Manager's DELETE /v1/accounts/:accountId/iam/assignments/:assignmentId of the Manager row on /Config/skills and of everyone's row on /Config/agents → 403 config_access_via_drive; OWNER's kortix access revoke of everyone's row → exit 1 naming the Drive route; both rows stay", async () => {
        const skills = row(await accessOf(owner, '/Config/skills'), 'role', '/Config/skills') ?? fail('the Manager row on /Config/skills', 'none');
        const everyone = row(await accessOf(owner, '/Config/agents'), 'workspace') ?? fail("everyone's row on /Config/agents", 'none');
        for (const assignmentId of [skills.grantId, everyone.grantId]) {
          (await ctx.client.as(manager).del('/v1/accounts/:accountId/iam/assignments/:assignmentId', { params: { accountId: team.id, assignmentId } }))
            .status(403)
            .body()
            .has('$.code', 'config_access_via_drive');
        }
        const r = await ownerCli.run(['access', 'revoke', everyone.grantId, ...at]);
        if (r.exitCode !== 1 || !r.all.includes('PUT or DELETE /v1/drives/:driveId/access')) fail("OWNER's kortix access revoke of a general row", r.all);
        const skillsAfter = row(await accessOf(owner, '/Config/skills'), 'role', '/Config/skills');
        const everyoneAfter = row(await accessOf(owner, '/Config/agents'), 'workspace');
        if (skillsAfter?.grantId !== skills.grantId || skillsAfter.level !== 'read') fail('the Manager row on /Config/skills stays at read', skillsAfter);
        if (everyoneAfter?.grantId !== everyone.grantId || everyoneAfter.level !== everyone.level) fail("everyone's row on /Config/agents stays", everyoneAfter);
      });
    } finally {
      ownerCli.dispose();
      memberCli.dispose();
      await setFeatureAsOperator(ctx, project.id, 'path_access', null).catch(() => undefined);
      await world.close();
    }
  },
);

const FILE = '/v1/drives/:driveId/files/content';
const CHANGES = '/v1/workspaces/:projectId/config/changes';
const POLICIES = '/v1/connectors/projects/:projectId/connectors/:slug/policies';
const CLOSE = '/v1/workspaces/:projectId/change-requests/:crId/close';

flow(
  'DRIVE-12',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 240_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, 'GET /v1/drives', `GET ${ACCESS}`, `PUT ${ACCESS}`, `DELETE ${GRANT}`, `GET ${FILE}`, `PUT ${FILE}`, `GET ${VERSIONS}`, `POST ${CHANGES}`, `PUT ${POLICIES}`, `POST ${CLOSE}`],
  },
  async (ctx) => {
    const { project, world } = await openWorld(ctx);
    const owner = ctx.client.as(ctx.P.OWNER);
    const operator = asPlatformAdmin(ctx);
    const config = '/Config/workflows/daily.md';
    const folder = '/Company/Field notes';
    const start = '# Daily\n';
    let driveId = '';
    const head = async () => (await owner.get(VERSIONS, { params: { projectId: project.id }, query: { limit: 1 } })).status(200).json<{ head: string }>().head;
    const read = async (as: typeof owner, path: string) => as.get(FILE, { params: { driveId }, query: { path } });
    const save = async (as: typeof owner, path: string, text: string) => as.put(FILE, text, { params: { driveId }, query: { path }, raw: true });
    const access = async (as: typeof owner, path: string) => as.get(ACCESS, { params: { driveId }, query: { path } });
    const share = async (path: string, level: 'read' | 'write') =>
      (await owner.put(ACCESS, { path, principalType: 'agent', principalId: 'worker', level }, { params: { driveId } })).status(200).json<{ grantId: string }>().grantId;
    try {
      await ctx.step('the split config with workflows/daily.md is committed; OWNER starts a session of the agent worker', async () => {
        await world.commitToMain({ ...SHARE_START, 'workflows/daily.md': start }, 'ke2e: a split config with a workflow');
      });
      // As session create stores a session while `path_access` is on: no repository access, by view mode.
      const session = await world.mintAgentSession({ agent: 'worker', launcher: ctx.P.OWNER, metadata: { repository_access: false, repository_access_view: true } });
      const agent = session.client;

      await ctx.step('the operator imports it, turns config_volume on, then path_access on → 200 each', async () => {
        (await operator.post(IMPORT, undefined, { params: { id: project.id } })).status(200).body().has('$.status', 'imported');
        await setFeatureAsOperator(ctx, project.id, 'config_volume', true);
        (await operator.put(FEATURES, { feature: 'path_access', enabled: true }, { params: { id: project.id } })).status(200).body().has('$.enabled', true);
        driveId = (await owner.get('/v1/drives', { query: { projectId: project.id } })).status(200).json<{ drives: Array<{ driveId: string }> }>().drives[0]!.driveId;
      });

      await ctx.step(`nobody shared ${folder} with worker: OWNER manages it; the session OWNER started → 404 on its access, a read and a save`, async () => {
        (await access(owner, folder)).status(200).body().has('$.access', 'manage');
        (await access(agent, folder)).status(404);
        (await read(agent, `${folder}/a.md`)).status(404);
        (await save(agent, `${folder}/a.md`, 'synthetic')).status(404);
      });

      await ctx.step(`OWNER saves a file in ${folder}, then shares it with worker at read → the session reads its access at read; a save → 403`, async () => {
        await makeFilesFolder(owner, driveId, folder);
        const grantId = await share(folder, 'read');
        (await access(agent, folder)).status(200).body().has('$.access', 'read');
        (await save(agent, `${folder}/a.md`, 'synthetic')).status(403);
        (await owner.del(GRANT, { params: { driveId, grantId } })).status([200, 202, 204]);
        (await access(agent, folder)).status(404);
      });

      await ctx.step(`OWNER shares ${config} with worker at write; with no rule that lets worker configure other agents, the save in Files and the config change → 202 held for a person each (reason agent_boundary); the head stays; OWNER closes the held change`, async () => {
        await share(config, 'write');
        const base = await head();
        type Held = { status?: string; change_request?: { cr_id?: string }; reason?: { code?: string } };
        const inFiles = (await save(agent, config, '# Daily, by worker\n')).status(202).json<Held>();
        const pushed = (await agent.post(CHANGES, { base, message: 'ke2e: by worker', files: [{ path: 'workflows/daily.md', content: '# Daily, by worker\n' }], removes: [] }, { params: { projectId: project.id } }))
          .status(202)
          .json<Held>();
        for (const held of [inFiles, pushed]) if (held.status !== 'held' || held.reason?.code !== 'agent_boundary' || !held.change_request?.cr_id) fail('held for a person, agent_boundary', { inFiles, pushed });
        if ((await head()) !== base) fail('the head stays', base);
        // A held change of the session's agent would hold its next save too: OWNER closes it (one or two change requests).
        for (const crId of new Set([inFiles.change_request!.cr_id!, pushed.change_request!.cr_id!])) {
          (await owner.post(CLOSE, {}, { params: { projectId: project.id, crId } })).status(200);
        }
      });

      await ctx.step(`OWNER allows "Configure other agents" (@agents: always_run) → the session's save of ${config} in Files → 200; OWNER reads the new text`, async () => {
        (await owner.put(POLICIES, { policies: [{ match: '@agents', action: 'always_run' }] }, { params: { projectId: project.id, slug: 'kortix' }, timeoutMs: 60_000 })).status(200);
        (await save(agent, config, '# Daily, by worker\n')).status(200);
        const now = (await read(owner, config)).status(200).text();
        if (now !== '# Daily, by worker\n') fail('the saved text', now);
      });

      await ctx.step(`OWNER lowers worker to read on ${config} → its save is held for a person (202 held), the text stays`, async () => {
        await share(config, 'read');
        (await save(agent, config, '# Daily, a suggestion\n')).status(202).body().has('$.status', 'held');
        const now = (await read(owner, config)).status(200).text();
        if (now !== '# Daily, by worker\n') fail('the text is unchanged', now);
      });
    } finally {
      await setFeatureAsOperator(ctx, project.id, 'path_access', null).catch(() => undefined);
      await world.close();
    }
  },
);
