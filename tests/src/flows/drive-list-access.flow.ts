/**
 * "Can list" and access through an agent (Drive-style Access Plan, decisions
 * AD82, AD83). Maps to spec §10b (DRIVE-20 … DRIVE-24).
 *
 * The operator imports a split config, turns `config_volume` on, then
 * `path_access` on: the switch stores general access and the default "Can
 * list" rows (everyone in the workspace sees the names in `/Config` and in
 * each ordinary top-level Files folder, and opens nothing there). The local
 * profile serves config volumes but no Drive storage, so a Files folder's
 * "Can list" row is set through `PUT access` and its refusal is read on a
 * path that holds no file. Every fixture is synthetic.
 */
import { flow } from '../core/flow';
import type { FlowContext } from '../core/types';
import { waitForStatus } from '../core/poll';
import { openWorld } from '../fixtures/agent-principals';
import { CliSandbox } from '../fixtures/cli';
import { makeFilesFolder } from '../fixtures/drive-folder';
import { asPlatformAdmin } from '../fixtures/enterprise-access';
import { setFeatureAsOperator } from '../fixtures/feature-flags';

const IMPORT = '/v1/admin/api/projects/:id/config-volume/import';
const FEATURES = '/v1/admin/api/projects/:id/features';
const DRIVES = '/v1/drives';
const FILES = '/v1/drives/:driveId/files';
const FILE = '/v1/drives/:driveId/files/content';
const ACCESS = '/v1/drives/:driveId/access';
const GRANT = '/v1/drives/:driveId/access/:grantId';
const VERSIONS = '/v1/workspaces/:projectId/config/versions';
const REQUESTS = '/v1/workspaces/:projectId/grant-requests';
const DECIDE = '/v1/workspaces/:projectId/grant-requests/:requestId/decide';
const ASSIGNMENTS = '/v1/accounts/:accountId/iam/assignments';
const AGENT_CONFIG = '/v1/workspaces/:projectId/agents/:agentName/config';

/** A split config: the root imports `agents/`; two agents and one workflow. */
const START: Record<string, string> = {
  'kortix.yaml': ['project:', '  name: example-org-list', 'default_agent: worker', 'imports:', '  - agents/', ''].join('\n'),
  'agents/worker.yaml': ['agents:', '  worker:', '    description: The sessions agent.', '    tools: "*"', '    kortix_permissions: [project.read, project.file.read]', ''].join('\n'),
  'agents/scout.yaml': ['agents:', '  scout:', '    description: Finds sources.', '    tools: "*"', '    kortix_permissions: [project.read]', ''].join('\n'),
  'workflows/daily.md': '# Daily\n\nRead the inbox.\n',
};

const DAILY = '/Config/workflows/daily.md';

type Entry = { path: string; type: string; access: string };
type General = { grantId: string; path: string; inherited: boolean; principalType: 'workspace' | 'role'; principalId: string | null; level: string; source: string };
type Access = { path: string; access: string; general?: General[] };
type Refusal = { code: string; request_access?: { resource_type: string; resource_id: string; level: string }; ask?: string };

const fail = (what: string, got: unknown): never => {
  throw new Error(`${what}; got ${typeof got === 'string' ? got : JSON.stringify(got)}`);
};

/**
 * A workspace with the split config in a config volume and a plain member
 * (project role `member`). `pathAccess` turns `path_access` on after the
 * import (the switch stores general access and the "Can list" rows).
 */
async function listWorld(ctx: FlowContext, opts: { pathAccess: boolean }) {
  const { team, project, world } = await openWorld(ctx);
  const operator = asPlatformAdmin(ctx);
  const owner = ctx.client.as(ctx.P.OWNER);
  const member = await team.addMember('member');
  await team.grantProjectRole(project.id, member.userId!, 'member');
  const asMember = ctx.client.as(member);
  await world.commitToMain(START, 'ke2e: a split config for Can list');
  (await operator.post(IMPORT, undefined, { params: { id: project.id } })).status(200).body().has('$.status', 'imported');
  // `config_volume` on switches `path_access` on with it (A8.5), unless an operator stored `false` first (a rollback).
  if (!opts.pathAccess) await setFeatureAsOperator(ctx, project.id, 'path_access', false);
  await setFeatureAsOperator(ctx, project.id, 'config_volume', true);
  if (opts.pathAccess) (await operator.put(FEATURES, { feature: 'path_access', enabled: true }, { params: { id: project.id } })).status(200).body().has('$.enabled', true);
  const driveId = (await owner.get(DRIVES, { query: { projectId: project.id } })).status(200).json<{ drives: Array<{ driveId: string }> }>().drives[0]!.driveId;
  // Each API process caches membership for up to 15 s.
  await waitForStatus(() => asMember.get(DRIVES, { query: { projectId: project.id } }), 200);
  const at = (path: string) => ({ params: { driveId }, query: { path } });
  const listing = async (as: typeof owner, path: string) => (await as.get(FILES, at(path))).status(200).json<{ entries: Entry[] }>().entries;
  const accessOf = async (as: typeof owner, path: string) => (await as.get(ACCESS, at(path))).status(200).json<Access>();
  const everyoneRow = (access: Access, path: string) => access.general?.find((r) => r.principalType === 'workspace' && r.path === path);
  const head = async () => (await owner.get(VERSIONS, { params: { projectId: project.id }, query: { limit: 1 } })).status(200).json<{ head: string }>().head;
  const close = async () => {
    await setFeatureAsOperator(ctx, project.id, 'path_access', null).catch(() => undefined);
    await world.close();
  };
  return { team, project, world, operator, owner, member, asMember, driveId, at, listing, accessOf, everyoneRow, head, close };
}

type ListWorld = Awaited<ReturnType<typeof listWorld>>;

/** The 403 `list_only` refusal of a path seen by name only (AD82), with the access request it carries. */
async function expectListOnly(response: { status(code: number): { json<T>(): T } }, driveId: string, path: string, level: string): Promise<Refusal> {
  const body = response.status(403).json<Refusal>();
  const asked = body.request_access;
  if (body.code !== 'list_only' || asked?.resource_type !== 'folder' || asked.resource_id !== `${driveId}:${path}` || asked.level !== level) fail(`403 list_only asking ${level} on ${path}`, body);
  if (!body.ask?.startsWith('kortix access ask folder ')) fail('the kortix access ask command', body);
  return body;
}

flow(
  'DRIVE-20',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 180_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, `GET ${DRIVES}`, `GET ${FILES}`, `GET ${FILE}`, `PUT ${FILE}`, `GET ${ACCESS}`, `PUT ${ACCESS}`],
  },
  async (ctx) => {
    const box: { w?: ListWorld } = {};
    const memberCli = new CliSandbox('drive20-member');
    try {
      await ctx.step('the split config is committed and imported; config_volume on, then path_access on (the switch stores the default "Can list" rows) → 200 each', async () => {
        box.w = await listWorld(ctx, { pathAccess: true });
      });
      const s = () => box.w ?? fail('the workspace', 'none');

      await ctx.step("the member lists /Config → kortix.yaml and workflows by name at access list; agents at read (everyone's stored row)", async () => {
        const entries = await s().listing(s().asMember, '/Config');
        const of = (path: string) => entries.find((e) => e.path === path)?.access;
        if (of('/Config/kortix.yaml') !== 'list' || of('/Config/workflows') !== 'list' || of('/Config/agents') !== 'read') fail('the names at list, agents at read', entries);
        const inside = await s().listing(s().asMember, '/Config/workflows');
        if (inside.find((e) => e.path === DAILY)?.access !== 'list') fail('a listed folder lists its names at list', inside);
      });

      await ctx.step(`the member opens ${DAILY} → 403 list_only asking read, with the kortix access ask command; a save → 403 list_only asking read too (at read a save is a suggestion, AD96); nothing saved`, async () => {
        await expectListOnly(await s().asMember.get(FILE, s().at(DAILY)), s().driveId, DAILY, 'read');
        const before = await s().head();
        await expectListOnly(await s().asMember.put(FILE, 'edited\n', { ...s().at(DAILY), raw: true }), s().driveId, DAILY, 'read');
        if ((await s().head()) !== before) fail('the head is unchanged', await s().head());
      });

      await ctx.step(`the member's real CLI: kortix drive ls /Config → exit 0, kortix.yaml at list; kortix drive cat ${DAILY} → exit 1 naming kortix access ask folder`, async () => {
        const minted = (await s().asMember.post('/v1/accounts/tokens', { name: ctx.fixtures.name('cli-drive20-member') })).status([200, 201]);
        const token = minted.json<{ secret_key?: string; id?: string; token_id?: string }>();
        const tokenId = token.id ?? token.token_id;
        if (tokenId) s().world.tokens.push(tokenId);
        const login = await memberCli.login(token.secret_key ?? fail('a member token', token), { noProject: true });
        if (login.exitCode !== 0) fail('the member logs in', login.all);
        const ls = await memberCli.run(['drive', 'ls', '/Config', '--workspace', s().project.id]);
        if (ls.exitCode !== 0 || !ls.stdout.split('\n').some((line) => /^\s*kortix\.yaml\s+list\b/.test(line))) fail('kortix drive ls shows kortix.yaml at list', ls.all);
        const cat = await memberCli.run(['drive', 'cat', DAILY, '--workspace', s().project.id]);
        if (cat.exitCode !== 1 || !cat.stderr.includes(`kortix access ask folder ${s().driveId}:${DAILY}`)) fail('kortix drive cat refuses with the ask', cat.all);
      });

      await ctx.step('OWNER saves a file in /Sales, then sets "Can list" on that Files folder (PUT access, everyone in the workspace, level list) → 200; GET access /Sales lists the row (manual); the member opening /Sales/plan.md → 403 list_only', async () => {
        await makeFilesFolder(s().owner, s().driveId, '/Sales');
        const set = (await s().owner.put(ACCESS, { path: '/Sales', principalType: 'workspace', level: 'list' }, { params: { driveId: s().driveId } })).status(200).json<{ grantId: string }>();
        const row = s().everyoneRow(await s().accessOf(s().owner, '/Sales'), '/Sales');
        if (row?.grantId !== set.grantId || row.level !== 'list' || row.source !== 'manual' || row.inherited) fail('the row reads back', row);
        await expectListOnly(await s().asMember.get(FILE, s().at('/Sales/plan.md')), s().driveId, '/Sales/plan.md', 'read');
      });

      await ctx.step('"Can list" for one person or agent → 400 list_level_general_only; OWNER saves a file in /Project, and the workspace row lands there as on any Files folder (AD98) → 200, GET access /Project lists it', async () => {
        const put = (body: Record<string, unknown>) => s().owner.put(ACCESS, body, { params: { driveId: s().driveId } });
        (await put({ path: '/Sales', principalType: 'user', principalId: s().member.userId, level: 'list' })).status(400).body().has('$.code', 'list_level_general_only');
        (await put({ path: '/Config/workflows', principalType: 'agent', principalId: 'worker', level: 'list' })).status(400).body().has('$.code', 'list_level_general_only');
        await makeFilesFolder(s().owner, s().driveId, '/Project');
        const project = (await put({ path: '/Project', principalType: 'workspace', level: 'list' })).status(200).json<{ grantId: string }>();
        const row = s().everyoneRow(await s().accessOf(s().owner, '/Project'), '/Project');
        if (row?.grantId !== project.grantId || row.level !== 'list') fail('the /Project row reads back', row);
      });
    } finally {
      memberCli.dispose();
      await box.w?.close();
    }
  },
);

flow(
  'DRIVE-21',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 180_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, `GET ${DRIVES}`, `GET ${FILES}`, `GET ${FILE}`, `PUT ${FILE}`, `GET ${ACCESS}`, `PUT ${ACCESS}`, `DELETE ${GRANT}`],
  },
  async (ctx) => {
    const box: { w?: ListWorld } = {};
    try {
      await ctx.step('the split config is imported; config_volume on, then path_access on → 200 each', async () => {
        box.w = await listWorld(ctx, { pathAccess: true });
      });
      const s = () => box.w ?? fail('the workspace', 'none');
      const names = async () => (await s().listing(s().asMember, '/Config')).map((e) => e.path);

      let seeded = '';
      await ctx.step('OWNER reads GET access /Config → general holds everyone in the workspace at list (seed)', async () => {
        const row = s().everyoneRow(await s().accessOf(s().owner, '/Config'), '/Config') ?? fail("everyone's row on /Config", 'none');
        if (row.level !== 'list' || row.source !== 'seed' || row.principalId !== null) fail("everyone's seeded list row on /Config", row);
        seeded = row.grantId;
      });

      await ctx.step(`OWNER removes it ("No access": DELETE the row) → 204; the member's listing of /Config holds no kortix.yaml and no workflows; ${DAILY} → 404`, async () => {
        (await s().owner.del(GRANT, { params: { driveId: s().driveId, grantId: seeded } })).status(204);
        const listed = await names();
        if (listed.includes('/Config/kortix.yaml') || listed.includes('/Config/workflows')) fail('the names are gone', listed);
        (await s().asMember.get(FILE, s().at(DAILY))).status(404);
      });

      await ctx.step(`OWNER sets it back (PUT access /Config, everyone, list) → 200 (manual); the member sees kortix.yaml at list again; ${DAILY} → 403 list_only`, async () => {
        (await s().owner.put(ACCESS, { path: '/Config', principalType: 'workspace', level: 'list' }, { params: { driveId: s().driveId } })).status(200);
        const row = s().everyoneRow(await s().accessOf(s().owner, '/Config'), '/Config');
        if (row?.level !== 'list' || row.source !== 'manual') fail('the row reads back, set by a person', row);
        const entries = await s().listing(s().asMember, '/Config');
        if (entries.find((e) => e.path === '/Config/kortix.yaml')?.access !== 'list') fail('kortix.yaml at list', entries);
        await expectListOnly(await s().asMember.get(FILE, s().at(DAILY)), s().driveId, DAILY, 'read');
      });

      let filesRow = '';
      await ctx.step('OWNER saves a file in /Sales, then sets "Can list" on it → 200; GET access /Sales/Q4 lists it inherited from /Sales; the member opening /Sales/Q4/plan.md → 403 list_only; the member setting general access there → 403', async () => {
        await makeFilesFolder(s().owner, s().driveId, '/Sales');
        filesRow = (await s().owner.put(ACCESS, { path: '/Sales', principalType: 'workspace', level: 'list' }, { params: { driveId: s().driveId } })).status(200).json<{ grantId: string }>().grantId;
        const inherited = s().everyoneRow(await s().accessOf(s().owner, '/Sales/Q4'), '/Sales');
        if (inherited?.grantId !== filesRow || !inherited.inherited) fail('the row of /Sales, inherited', inherited);
        await expectListOnly(await s().asMember.get(FILE, s().at('/Sales/Q4/plan.md')), s().driveId, '/Sales/Q4/plan.md', 'read');
        (await s().asMember.put(ACCESS, { path: '/Sales', principalType: 'workspace', level: 'list' }, { params: { driveId: s().driveId } })).status(403);
      });

      await ctx.step('OWNER sets /Sales to "No access" (DELETE the row) → 204; GET access /Sales lists no general row; the member opening /Sales/Q4/plan.md → 404', async () => {
        (await s().owner.del(GRANT, { params: { driveId: s().driveId, grantId: filesRow } })).status(204);
        const general = (await s().accessOf(s().owner, '/Sales')).general;
        if (!general || general.length !== 0) fail('no general row on /Sales', general);
        (await s().asMember.get(FILE, s().at('/Sales/Q4/plan.md'))).status(404);
      });
    } finally {
      await box.w?.close();
    }
  },
);

flow(
  'DRIVE-22',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 180_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, `GET ${DRIVES}`, `GET ${FILE}`, `GET ${ACCESS}`, `PUT ${ACCESS}`, `POST ${REQUESTS}`, `GET ${REQUESTS}`, `POST ${DECIDE}`],
  },
  async (ctx) => {
    const box: { w?: ListWorld } = {};
    try {
      await ctx.step('the split config is imported; config_volume on, then path_access on → 200 each', async () => {
        box.w = await listWorld(ctx, { pathAccess: true });
      });
      const s = () => box.w ?? fail('the workspace', 'none');
      const params = () => ({ projectId: s().project.id });

      let requestId = '';
      await ctx.step(`the member opens ${DAILY} → 403 list_only; sends its request_access to POST grant-requests → 202 open, from the member`, async () => {
        const refusal = await expectListOnly(await s().asMember.get(FILE, s().at(DAILY)), s().driveId, DAILY, 'read');
        const asked = (await s().asMember.post(REQUESTS, { ...refusal.request_access, reason: 'Review the daily workflow' }, { params: params() }))
          .status(202)
          .json<{ request_id: string; status: string; requester_type: string; resource_id: string; level: string }>();
        if (asked.status !== 'open' || asked.requester_type !== 'user' || asked.resource_id !== `${s().driveId}:${DAILY}` || asked.level !== 'read') fail('an open request from the member', asked);
        requestId = asked.request_id;
      });

      await ctx.step('OWNER lists open requests → it is there; the member deciding it → 403', async () => {
        const open = (await s().owner.get(REQUESTS, { params: params() })).status(200).json<{ requests: Array<{ request_id: string; resource_id: string }> }>().requests;
        if (!open.some((r) => r.request_id === requestId && r.resource_id === `${s().driveId}:${DAILY}`)) fail('the manager sees the request', open);
        (await s().asMember.post(DECIDE, { decision: 'allow' }, { params: { ...params(), requestId } })).status(403);
      });

      await ctx.step(`OWNER allows it → 200; the member opens ${DAILY} → 200 with the committed bytes, at read`, async () => {
        (await s().owner.post(DECIDE, { decision: 'allow' }, { params: { ...params(), requestId } })).status(200).body().has('$.decision', 'allow');
        const read = (await s().asMember.get(FILE, s().at(DAILY))).status(200).text();
        if (read !== START['workflows/daily.md']) fail('the committed bytes', read);
        const access = (await s().accessOf(s().asMember, DAILY)).access;
        if (access !== 'read') fail('the member reads it', access);
      });
    } finally {
      await box.w?.close();
    }
  },
);

flow(
  'DRIVE-23',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 240_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, `GET ${DRIVES}`, `GET ${FILE}`, `PUT ${FILE}`, `GET ${ACCESS}`, `PUT ${ACCESS}`, `DELETE ${GRANT}`, `GET ${VERSIONS}`, `POST ${ASSIGNMENTS}`, `GET ${AGENT_CONFIG}`],
  },
  async (ctx) => {
    const box: { w?: ListWorld } = {};
    try {
      await ctx.step("the split config is imported; config_volume on, then path_access on → 200 each; OWNER removes everyone's read row on /Config/agents → 204 (only an agent the member uses opens its file now)", async () => {
        const w = (box.w = await listWorld(ctx, { pathAccess: true }));
        const row = w.everyoneRow(await w.accessOf(w.owner, '/Config/agents'), '/Config/agents') ?? fail("everyone's row on /Config/agents", 'none');
        (await w.owner.del(GRANT, { params: { driveId: w.driveId, grantId: row.grantId } })).status(204);
      });
      const s = () => box.w ?? fail('the workspace', 'none');

      await ctx.step('OWNER saves a file in the Files folder /Research, then shares /Config/workflows and /Research with the agent worker at write → 200 each', async () => {
        await makeFilesFolder(s().owner, s().driveId, '/Research');
        for (const path of ['/Config/workflows', '/Research']) {
          (await s().owner.put(ACCESS, { path, principalType: 'agent', principalId: 'worker', level: 'write' }, { params: { driveId: s().driveId } })).status(200);
        }
      });

      await ctx.step("before the member may use worker: its file → 404, its config → 404, /Config/workflows/daily.md → 403 list_only, /Research → 404", async () => {
        (await s().asMember.get(FILE, s().at('/Config/agents/worker.yaml'))).status(404);
        (await s().asMember.get(AGENT_CONFIG, { params: { projectId: s().project.id, agentName: 'worker' } })).status(404);
        await expectListOnly(await s().asMember.get(FILE, s().at(DAILY)), s().driveId, DAILY, 'read');
        (await s().asMember.get(ACCESS, s().at('/Research'))).status(404);
      });

      await ctx.step('OWNER gives the member the agent worker (IAM agent-user) → 201', async () => {
        (await s().owner.post(
          ASSIGNMENTS,
          { principal_type: 'user', principal_id: s().member.userId, role_key: 'agent-user', scope_type: 'project', scope_id: s().project.id, object_type: 'agent', object_id: 'worker' },
          { params: { accountId: s().team.id } },
        )).status(201);
      });

      await ctx.step("the member reads worker's file at read and its config → 200 with access read (no agent_config_not_shared)", async () => {
        await waitForStatus(() => s().asMember.get(FILE, s().at('/Config/agents/worker.yaml')), 200);
        if ((await s().accessOf(s().asMember, '/Config/agents/worker.yaml')).access !== 'read') fail("the member reads worker's file", null);
        (await s().asMember.get(AGENT_CONFIG, { params: { projectId: s().project.id, agentName: 'worker' } })).status(200).body().has('$.access.level', 'read');
      });

      await ctx.step(`the member reads ${DAILY}, which worker writes → 200 with the committed bytes, at read (write never passes through an agent)`, async () => {
        const read = (await s().asMember.get(FILE, s().at(DAILY))).status(200).text();
        if (read !== START['workflows/daily.md']) fail('the committed bytes', read);
        const access = (await s().accessOf(s().asMember, DAILY)).access;
        if (access !== 'read') fail('read through worker, capped', access);
      });

      await ctx.step(`the member's save of ${DAILY} → 202 held as a suggestion, the head unchanged; sharing /Config/workflows → 403`, async () => {
        const before = await s().head();
        (await s().asMember.put(FILE, '# Daily\n\nEdited by a member.\n', { ...s().at(DAILY), raw: true })).status(202).body().has('$.status', 'held');
        if ((await s().head()) !== before) fail('the head is unchanged', await s().head());
        (await s().asMember.put(ACCESS, { path: '/Config/workflows', principalType: 'user', principalId: s().member.userId, level: 'write' }, { params: { driveId: s().driveId } })).status(403);
      });

      await ctx.step('the Files folder /Research that worker writes: the member reaches it at read; a save → 403', async () => {
        const access = (await s().accessOf(s().asMember, '/Research')).access;
        if (access !== 'read') fail('read through worker, capped', access);
        (await s().asMember.put(FILE, 'notes\n', { ...s().at('/Research/notes.md'), raw: true })).status(403);
      });
    } finally {
      await box.w?.close();
    }
  },
);

flow(
  'DRIVE-24',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 180_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, `GET ${DRIVES}`, `GET ${FILES}`, `GET ${FILE}`, `PUT ${FILE}`, `GET ${ACCESS}`, `PUT ${ACCESS}`],
  },
  async (ctx) => {
    const box: { w?: ListWorld } = {};
    try {
      await ctx.step('the split config is imported; the operator stores path_access off (a rollback), then config_volume on → 200 each', async () => {
        box.w = await listWorld(ctx, { pathAccess: false });
      });
      const s = () => box.w ?? fail('the workspace', 'none');
      const flagOff = async () => {
        const root = (await s().listing(s().asMember, '/')).map((e) => e.path);
        if (root.some((p) => p.toLowerCase().startsWith('/config'))) fail('no /Config in Files', root);
        if ((await s().owner.get(ACCESS, s().at('/Sales'))).status(200).json<Access>().general !== undefined) fail('GET access carries no general rows', null);
        (await s().asMember.get(FILE, s().at('/Sales/plan.md'))).status(404);
      };

      await ctx.step('flag off: Files lists no /Config; GET access /Sales has no general rows; the member opening /Sales/plan.md → 404; "Can list" on /Sales → 400', async () => {
        await flagOff();
        (await s().owner.put(ACCESS, { path: '/Sales', principalType: 'workspace', level: 'list' }, { params: { driveId: s().driveId } })).status(400);
      });

      await ctx.step('path_access on, OWNER saves a file in /Sales, and "Can list" on /Sales → 200 each; the member opening /Sales/plan.md → 403 list_only', async () => {
        (await s().operator.put(FEATURES, { feature: 'path_access', enabled: true }, { params: { id: s().project.id } })).status(200).body().has('$.enabled', true);
        await makeFilesFolder(s().owner, s().driveId, '/Sales');
        (await s().owner.put(ACCESS, { path: '/Sales', principalType: 'workspace', level: 'list' }, { params: { driveId: s().driveId } })).status(200);
        await expectListOnly(await s().asMember.get(FILE, s().at('/Sales/plan.md')), s().driveId, '/Sales/plan.md', 'read');
      });

      await ctx.step('path_access off again → 200; the stored row has no effect: no /Config, no general rows, the member opening /Sales/plan.md → 404', async () => {
        await setFeatureAsOperator(ctx, s().project.id, 'path_access', false);
        await flagOff();
      });
    } finally {
      await box.w?.close();
    }
  },
);
