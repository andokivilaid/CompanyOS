/**
 * What a person adds to the session they start with an agent (Drive-style
 * Access Plan B6; decisions AD84, AD85, AD97). Maps to spec §10b
 * (DRIVE-30..34). With `path_access` on:
 *
 * - DRIVE-30 (AD84): a create that chooses nothing, with no saved default,
 *   sees only the agent's view: none of the person's files, Memory kept.
 * - DRIVE-31 (AD84): "All your files" (`file_scope: null`, or a saved default
 *   of null) reaches the whole folder.
 * - DRIVE-32 (AD84): My Kortix acts as its person: with no choice it sees the
 *   whole folder.
 * - DRIVE-33 (AD85): My Kortix saves config at its person's own level: write
 *   saves directly, read makes a suggestion; it still shares nothing (AD12).
 * - DRIVE-34 (AD97): a person adds their own secret to their own private
 *   session on top of the agent's grant; another person's session never
 *   receives it, and a value shared with everyone stays refused outside the
 *   grant, also under an identifier that differs only in case. Only the
 *   person adds one: an app holding their OAuth token does not. A session
 *   another person reaches through a Space never takes one, and filing or
 *   sharing that would let another person reach a session holding one, or
 *   holding the person's own value of a secret, is refused (409
 *   `PERSONAL_SECRET_REQUIRES_PRIVATE_SESSION`), also through a session it
 *   started.
 *
 * The local profile has no sandbox and no model: a create that passes the
 * file scope check answers 409 `no_model_available`, so a session here is a
 * row with the metadata the create stores and a credential bound to it
 * (`fixtures/own-files.ts`). What the create stores is proven by the DB suite
 * `apps/api/src/__tests__/integration-session-file-scope-creators.test.ts`
 * (g). It has no drive storage either: an authorized write answers 503
 * `drive_storage_unavailable`, a refused one 404. Every fixture is synthetic.
 */
import { flow } from '../core/flow';
import type { FlowContext } from '../core/types';
import { asPlatformAdmin } from '../fixtures/enterprise-access';
import { setFeatureAsOperator } from '../fixtures/feature-flags';
import { openWorld } from '../fixtures/agent-principals';
import { OWN_FILES_AGENT as AGENT, OWN_FILES_SPLIT, boundSession, check, ownFilesWorld, putFile } from '../fixtures/own-files';

const FEATURES = '/v1/admin/api/projects/:id/features';
const IMPORT = '/v1/admin/api/projects/:id/config-volume/import';
const SESSIONS = '/v1/workspaces/:projectId/sessions';
const FILE_SCOPE = '/v1/workspaces/:projectId/agents/:agentName/file-scope';
const CONTENT = '/v1/drives/:driveId/files/content';
const FILES = '/v1/drives/:driveId/files';
const ACCESS = '/v1/drives/:driveId/access';
const VERSIONS = '/v1/workspaces/:projectId/config/versions';
const SCOPE = '/v1/workspaces/:projectId/sessions/:sessionId/scope';
const SHARING = '/v1/workspaces/:projectId/sessions/:sessionId/sharing';
const SECRETS = '/v1/workspaces/:projectId/secrets';
const PERSONAL = '/v1/workspaces/:projectId/secrets/:name/personal';
const SECRET_REQUESTS = '/v1/workspaces/:projectId/secret-requests';
const SPACES = '/v1/workspaces/:projectId/session-groups';
const SPACE_SHARING = '/v1/workspaces/:projectId/session-groups/:groupId/sharing';
const FILE_INTO_SPACE = '/v1/workspaces/:projectId/sessions/:sessionId/group';
const OAUTH = ['POST /v1/oauth/register', 'GET /v1/oauth/authorize', 'POST /v1/oauth/authorize/consent', 'POST /v1/oauth/token'];
const MY_KORTIX = 'mykortix';
/** The grant the session mint writes on a My Kortix token: the platform grant, no service account. */
const MY_KORTIX_GRANT = { agent: MY_KORTIX, permissions: 'all', connectors: 'all', env: 'all' };

type Client = ReturnType<FlowContext['client']['as']>;

/** The split config with My Kortix turned on (`builtin_agents.my_kortix`). */
const WITH_MY_KORTIX: Record<string, string> = {
  ...OWN_FILES_SPLIT,
  'kortix.yaml': OWN_FILES_SPLIT['kortix.yaml']!.replace('imports:', 'builtin_agents:\n  my_kortix: true\nimports:'),
};

/** `ownFilesWorld` with `path_access` turned on, and the member's drive and folder. */
async function startWorld(ctx: FlowContext, files?: Record<string, string>) {
  const opened = await ownFilesWorld(ctx, { files });
  (await asPlatformAdmin(ctx).put(FEATURES, { feature: 'path_access', enabled: true }, { params: { id: opened.project.id } })).status(200).body().has('$.enabled', true);
  const person = ctx.client.as(opened.member);
  const drive = (await person.get('/v1/drives', { query: { projectId: opened.project.id } }))
    .status(200)
    .json<{ drives: Array<{ driveId: string; personalFolder: string | null }> }>().drives[0]!;
  check(!!drive.personalFolder?.startsWith('/Users/'), 'the member has a personal folder', drive);
  return { ...opened, person, driveId: drive.driveId, own: drive.personalFolder! };
}

/** A write `path` passes authorization: 200, or 503 `drive_storage_unavailable` without drive storage. */
async function writePasses(client: Client, driveId: string, path: string) {
  const r = await putFile(client, driveId, path);
  r.status([200, 503]);
  if (r.statusCode === 503) r.body().has('$.code', 'drive_storage_unavailable');
}

/** A create through the sessions route passes the file scope check: the local profile then answers its model refusal. */
async function createPassesScope(ctx: FlowContext, client: Client, projectId: string, body: Record<string, unknown>, stored: unknown) {
  const r = await client.post(SESSIONS, body, { params: { projectId } });
  if (ctx.env.target === 'local') {
    r.status(409).body().has('$.code', 'no_model_available');
    return;
  }
  r.status(201);
  const made = r.json<{ session_id: string; metadata?: { file_scope?: unknown } }>();
  ctx.track('session', made.session_id, { projectId });
  check(JSON.stringify(made.metadata?.file_scope ?? null) === JSON.stringify(stored), 'the create stores the file scope', made.metadata);
}

flow(
  'DRIVE-30',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 240_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, 'GET /v1/drives', `GET ${FILE_SCOPE}`, `POST ${SESSIONS}`, `GET ${FILES}`, `GET ${CONTENT}`, `PUT ${CONTENT}`, 'POST /v1/accounts/tokens'],
  },
  async (ctx) => {
    const { project, world, member, person, driveId, own } = await startWorld(ctx);
    const scopeParams = { projectId: project.id, agentName: AGENT };
    try {
      await ctx.step('with nothing saved, the member reads the default of the agent → 200 file_scope [] (none of their files) and updated_at null (the rule, AD84)', async () => {
        (await person.get(FILE_SCOPE, { params: scopeParams })).status(200).body().has('$.agent_name', AGENT).has('$.file_scope', []).has('$.updated_at', null);
      });

      await ctx.step('a create that names no file_scope passes the file scope check (local: 409 no_model_available; with a model: 201 storing {paths: [], from: agent_view})', async () => {
        await createPassesScope(ctx, person, project.id, { agent_name: AGENT }, { paths: [], from: 'agent_view' });
      });

      await ctx.step("the member's session with that stored scope → 404 on a write and a read of <folder>/a.md; the listing of <folder> names only Memory; a write into Memory passes authorization", async () => {
        const session = await boundSession(ctx, world, member, member.userId!, { file_scope: { paths: [], from: 'agent_view' } });
        (await putFile(session.client, driveId, `${own}/a.md`)).status(404);
        (await session.client.get(CONTENT, { params: { driveId }, query: { path: `${own}/a.md` } })).status(404);
        const names = (await session.client.get(FILES, { params: { driveId }, query: { path: own } })).status(200).json<{ entries: Array<{ name: string }> }>().entries.map((e) => e.name);
        check(JSON.stringify(names) === JSON.stringify(['Memory']), 'the folder lists Memory only', names);
        await writePasses(session.client, driveId, `${own}/Memory/synthetic-page.md`);
      });
    } finally {
      await setFeatureAsOperator(ctx, project.id, 'path_access', null).catch(() => undefined);
      await world.close();
    }
  },
);

flow(
  'DRIVE-31',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 240_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, 'GET /v1/drives', `GET ${FILE_SCOPE}`, `PUT ${FILE_SCOPE}`, `POST ${SESSIONS}`, `PUT ${CONTENT}`, 'POST /v1/accounts/tokens'],
  },
  async (ctx) => {
    const { project, world, member, person, driveId, own } = await startWorld(ctx);
    const scopeParams = { projectId: project.id, agentName: AGENT };
    try {
      await ctx.step('a create with file_scope null ("All your files") passes the file scope check (local: 409 no_model_available; with a model: 201 storing no scope)', async () => {
        await createPassesScope(ctx, person, project.id, { agent_name: AGENT, file_scope: null }, null);
      });

      await ctx.step('the member saves "All your files" as the default of the agent: PUT null → 200 file_scope null with updated_at set; GET reads null back', async () => {
        const saved = (await person.put(FILE_SCOPE, { file_scope: null }, { params: scopeParams })).status(200);
        saved.body().has('$.file_scope', null);
        check(typeof saved.json<{ updated_at: unknown }>().updated_at === 'string', 'the default is saved', saved.text());
        (await person.get(FILE_SCOPE, { params: scopeParams })).status(200).body().has('$.file_scope', null);
      });

      await ctx.step('a create that names nothing now passes the check with the saved whole folder (local: 409 no_model_available; with a model: 201 storing no scope)', async () => {
        await createPassesScope(ctx, person, project.id, { agent_name: AGENT }, null);
      });

      await ctx.step("the member's session with no stored scope (what both creates store) reaches the whole folder: writes of <folder>/a.md and <folder>/notes/c.md pass authorization", async () => {
        const session = await boundSession(ctx, world, member, member.userId!, {});
        await writePasses(session.client, driveId, `${own}/a.md`);
        await writePasses(session.client, driveId, `${own}/notes/c.md`);
      });
    } finally {
      await setFeatureAsOperator(ctx, project.id, 'path_access', null).catch(() => undefined);
      await world.close();
    }
  },
);

flow(
  'DRIVE-32',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 240_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, 'GET /v1/drives', `GET ${FILE_SCOPE}`, `POST ${SESSIONS}`, `PUT ${CONTENT}`, 'POST /v1/accounts/tokens'],
  },
  async (ctx) => {
    const { project, world, member, person, driveId, own } = await startWorld(ctx, WITH_MY_KORTIX);
    try {
      await ctx.step('with nothing saved, the member reads the default of My Kortix → 200 file_scope null (the whole folder) and updated_at null; the default of worker stays []', async () => {
        (await person.get(FILE_SCOPE, { params: { projectId: project.id, agentName: MY_KORTIX } })).status(200).body().has('$.agent_name', MY_KORTIX).has('$.file_scope', null).has('$.updated_at', null);
        (await person.get(FILE_SCOPE, { params: { projectId: project.id, agentName: AGENT } })).status(200).body().has('$.file_scope', []);
      });

      await ctx.step('a My Kortix create that names no file_scope passes the file scope check (local: 409 no_model_available; with a model: 201 storing no scope)', async () => {
        await createPassesScope(ctx, person, project.id, { agent_name: MY_KORTIX }, null);
      });

      await ctx.step("the member's My Kortix session with no stored scope reaches the whole folder: a write of <folder>/plan.md passes authorization", async () => {
        const session = await boundSession(ctx, world, member, member.userId!, {}, { agentName: MY_KORTIX, agentGrant: MY_KORTIX_GRANT });
        await writePasses(session.client, driveId, `${own}/plan.md`);
      });
    } finally {
      await setFeatureAsOperator(ctx, project.id, 'path_access', null).catch(() => undefined);
      await world.close();
    }
  },
);

flow(
  'DRIVE-33',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 240_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, 'GET /v1/drives', `PUT ${ACCESS}`, `GET ${CONTENT}`, `PUT ${CONTENT}`, `GET ${VERSIONS}`, 'POST /v1/accounts/tokens'],
  },
  async (ctx) => {
    const { project, world, member, driveId } = await startWorld(ctx, WITH_MY_KORTIX);
    const owner = ctx.client.as(ctx.P.OWNER);
    const path = `/Config/agents/${AGENT}.yaml`;
    const head = async () => (await owner.get(VERSIONS, { params: { projectId: project.id }, query: { limit: 1 } })).status(200).json<{ head: string }>().head;
    const text = async () => (await owner.get(CONTENT, { params: { driveId }, query: { path } })).status(200).text();
    const everyone = async (level: 'read' | 'write') =>
      (await owner.put(ACCESS, { path: '/Config/agents', principalType: 'workspace', level }, { params: { driveId } })).status(200);
    const edit = (description: string) => ['agents:', `  ${AGENT}:`, `    description: ${description}`, '    tools: "*"', '    kortix_permissions: [project.read, project.file.read]', ''].join('\n');
    try {
      const mine = await boundSession(ctx, world, member, member.userId!, {}, { agentName: MY_KORTIX, agentGrant: MY_KORTIX_GRANT });

      await ctx.step(`OWNER gives everyone in the workspace write on /Config/agents → 200; the member's My Kortix session saves ${path} in Files → 200, the head moves and OWNER reads the new text (AD85: no suggestion)`, async () => {
        await everyone('write');
        const before = await head();
        (await putFile(mine.client, driveId, path, edit('Saved by My Kortix.'))).status(200);
        check((await head()) !== before, 'the head moves', before);
        const now = await text();
        check(now.includes('Saved by My Kortix.'), 'OWNER reads the saved text', now);
      });

      await ctx.step(`OWNER lowers everyone to read on /Config/agents → the same session's save of ${path} is a suggestion (202 status held); the head and the text stay`, async () => {
        await everyone('read');
        const before = await head();
        (await putFile(mine.client, driveId, path, edit('Suggested by My Kortix.'))).status(202).body().has('$.status', 'held');
        check((await head()) === before, 'the head stays', before);
        const now = await text();
        check(now.includes('Saved by My Kortix.') && !now.includes('Suggested by My Kortix.'), 'the text is unchanged', now);
      });

      await ctx.step(`the session still shares nothing (AD12): its share of ${path} with the member → 403 session_cannot_share`, async () => {
        (await mine.client.put(ACCESS, { path, principalType: 'user', principalId: member.userId, level: 'read' }, { params: { driveId } }))
          .status(403)
          .body()
          .has('$.code', 'session_cannot_share');
      });
    } finally {
      await setFeatureAsOperator(ctx, project.id, 'path_access', null).catch(() => undefined);
      await world.close();
    }
  },
);

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

/** An OAuth access token (`kortix_oat_`) the person behind `person` grants a public client for workspace `projectId`: what a connected app holds. */
async function oauthTokenOf(ctx: FlowContext, person: Client, projectId: string): Promise<string> {
  const anon = ctx.client.as(ctx.P.ANON);
  const redirectUri = 'http://127.0.0.1:33419/callback';
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const clientId = (await anon.post('/v1/oauth/register', { client_name: 'DRIVE-34 app', redirect_uris: [redirectUri] })).status(201).json<{ client_id: string }>().client_id;
  const authorize = (await anon.get('/v1/oauth/authorize', {
    query: { client_id: clientId, redirect_uri: redirectUri, response_type: 'code', state: 'st', code_challenge: challenge, code_challenge_method: 'S256' },
  })).status(302);
  const requestId = new URL(authorize.header('location')!).searchParams.get('request_id') ?? '';
  const consent = (await person.post('/v1/oauth/authorize/consent', { request_id: requestId, approved: true, workspace_id: projectId })).status(200);
  const code = new URL(consent.json<{ redirect_uri: string }>().redirect_uri).searchParams.get('code') ?? '';
  const form = new FormData();
  for (const [k, v] of Object.entries({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri, code_verifier: verifier })) form.append(k, v);
  return (await anon.post('/v1/oauth/token', form)).status(200).json<{ access_token: string }>().access_token;
}

/** A kortix.yaml: the agent `worker` is granted the secret WORKER_KEY only. */
const SECRETS_MANIFEST = [
  'project:',
  '  name: example-org-own-secrets',
  'default_agent: worker',
  'agents:',
  '  kortix: {}',
  '  worker:',
  '    kortix_permissions: [project.read, project.secret.read, project.secret.write]',
  '    secrets: [WORKER_KEY]',
  '',
].join('\n');

flow(
  'DRIVE-34',
  {
    domain: 'secrets',
    requires: ['database', 'configVolume'],
    timeoutMs: 240_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, `POST ${SECRETS}`, `PUT ${PERSONAL}`, `GET ${SCOPE}`, `PUT ${SCOPE}`, `PUT ${SHARING}`, `POST ${SECRET_REQUESTS}`, `POST ${SPACES}`, `PUT ${SPACE_SHARING}`, `PUT ${FILE_INTO_SPACE}`, ...OAUTH],
  },
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx);
    const owner = ctx.client.as(ctx.P.OWNER);
    const params = { projectId: project.id };
    const [alice, bruno] = [await team.addMember('member'), await team.addMember('member')];
    /** The names of `names` the session never receives (`withheld` of a secret request its credential makes). */
    const withheld = async (client: Client, names: string[]) =>
      ((await client.post(SECRET_REQUESTS, { names }, { params })).status(200).json<{ withheld?: Array<{ name: string }> }>().withheld ?? [])
        .map((w) => w.name)
        .sort();
    const scopeOf = (sessionId: string) => ({ params: { ...params, sessionId } });
    try {
      await world.writeManifest(SECRETS_MANIFEST, 'ke2e: worker holds WORKER_KEY');
      for (const p of [alice, bruno]) {
        await team.grantProjectRole(project.id, p.userId!, 'member');
        await world.grantRun('worker', p);
      }
      // Minted while the grant resolves from the git commit the fixture wrote; the volume then serves the same config.
      const aliceRun = await world.mintAgentSession({ agent: 'worker', launcher: alice });
      const brunoRun = await world.mintAgentSession({ agent: 'worker', launcher: bruno });
      // A second session of alice's, for the Space steps.
      const aliceSpaceRun = await world.mintAgentSession({ agent: 'worker', launcher: alice });
      // A session of alice's and one it started (a subagent), for the started-session step.
      const aliceStarter = await world.mintAgentSession({ agent: 'worker', launcher: alice });
      const aliceStarted = await world.mintAgentSession({ agent: 'worker', launcher: alice, metadata: { spawned_by_session: aliceStarter.sessionId } });
      // A session of alice's that holds nothing she added, for the own-value step.
      const aliceShareRun = await world.mintAgentSession({ agent: 'worker', launcher: alice });
      // Drive-style access needs the config volume first.
      (await asPlatformAdmin(ctx).post(IMPORT, undefined, { params: { id: project.id } })).status(200).body().has('$.status', 'imported');
      await setFeatureAsOperator(ctx, project.id, 'path_access', false);
      await setFeatureAsOperator(ctx, project.id, 'config_volume', true);

      await ctx.step('OWNER saves WORKER_KEY and OPEN_KEY for everyone, ALICE_KEY shared with alice only, and PERSONAL_KEY; alice sets her own value of PERSONAL_KEY → 200 each', async () => {
        for (const name of ['WORKER_KEY', 'OPEN_KEY', 'PERSONAL_KEY']) {
          (await owner.post(SECRETS, { name, value: `${name.toLowerCase()}-synthetic` }, { params })).status(200);
        }
        (await owner.post(SECRETS, { name: 'ALICE_KEY', value: 'alice-key-synthetic', shared_with: [{ principal_type: 'user', principal_id: alice.userId }] }, { params })).status(200);
        (await ctx.client.as(alice).put(PERSONAL, { value: 'personal-key-alice' }, { params: { ...params, name: 'PERSONAL_KEY' } })).status(200);
      });

      await ctx.step("path_access off: alice adding ALICE_KEY to her own private session → 403 NOT_IN_AGENT_GRANT; her session's secret request withholds ALICE_KEY and OPEN_KEY", async () => {
        await setFeatureAsOperator(ctx, project.id, 'path_access', false);
        (await ctx.client.as(alice).put(SCOPE, { secrets: ['WORKER_KEY', 'ALICE_KEY'] }, scopeOf(aliceRun.sessionId))).status(403).body().has('$.code', 'NOT_IN_AGENT_GRANT');
        const names = await withheld(aliceRun.client, ['WORKER_KEY', 'ALICE_KEY', 'OPEN_KEY']);
        check(JSON.stringify(names) === JSON.stringify(['ALICE_KEY', 'OPEN_KEY']), 'the session withholds what the grant does not name', names);
      });

      await ctx.step("path_access on: an app alice connected cannot add her secrets: her OAuth token adding ALICE_KEY and PERSONAL_KEY → 403 NOT_IN_AGENT_GRANT; the scope is unchanged", async () => {
        await setFeatureAsOperator(ctx, project.id, 'path_access', true);
        const app = ctx.client.withBearer(await oauthTokenOf(ctx, ctx.client.as(alice), project.id), 'ALICE_APP');
        (await app.put(SCOPE, { secrets: ['WORKER_KEY', 'ALICE_KEY', 'PERSONAL_KEY'] }, scopeOf(aliceRun.sessionId))).status(403).body().has('$.code', 'NOT_IN_AGENT_GRANT');
        (await ctx.client.as(alice).get(SCOPE, scopeOf(aliceRun.sessionId))).status(200).body().has('$.secrets_allowlist', null);
      });

      await ctx.step('path_access on: alice adds ALICE_KEY and PERSONAL_KEY on top of the grant → 200; the scope reads back WORKER_KEY, ALICE_KEY, PERSONAL_KEY', async () => {
        const r = (await ctx.client.as(alice).put(SCOPE, { secrets: ['WORKER_KEY', 'ALICE_KEY', 'PERSONAL_KEY'] }, scopeOf(aliceRun.sessionId))).status(200);
        r.body().has('$.secrets_allowlist', ['WORKER_KEY', 'ALICE_KEY', 'PERSONAL_KEY']);
        (await ctx.client.as(alice).get(SCOPE, scopeOf(aliceRun.sessionId))).status(200).body().has('$.secrets_allowlist', ['WORKER_KEY', 'ALICE_KEY', 'PERSONAL_KEY']);
      });

      await ctx.step("alice's session now receives ALICE_KEY and PERSONAL_KEY: its secret request withholds only OPEN_KEY", async () => {
        const names = await withheld(aliceRun.client, ['WORKER_KEY', 'ALICE_KEY', 'PERSONAL_KEY', 'OPEN_KEY']);
        check(JSON.stringify(names) === JSON.stringify(['OPEN_KEY']), 'the session withholds only the value outside both', names);
      });

      await ctx.step('a value shared with everyone outside the grant stays refused: alice adding OPEN_KEY → 403 NOT_IN_AGENT_GRANT; the scope is unchanged', async () => {
        (await ctx.client.as(alice).put(SCOPE, { secrets: ['WORKER_KEY', 'ALICE_KEY', 'OPEN_KEY'] }, scopeOf(aliceRun.sessionId))).status(403).body().has('$.code', 'NOT_IN_AGENT_GRANT');
        (await ctx.client.as(alice).get(SCOPE, scopeOf(aliceRun.sessionId))).status(200).body().has('$.secrets_allowlist', ['WORKER_KEY', 'ALICE_KEY', 'PERSONAL_KEY']);
      });

      await ctx.step("alice's session itself cannot add her secrets: its own credential sending the same list → 403 agent_scope_insufficient", async () => {
        (await aliceRun.client.put(SCOPE, { secrets: ['WORKER_KEY', 'ALICE_KEY', 'PERSONAL_KEY'] }, scopeOf(aliceRun.sessionId))).status(403).body().has('$.code', 'agent_scope_insufficient');
      });

      await ctx.step("another person's session never receives alice's secrets: bruno adding ALICE_KEY or PERSONAL_KEY to his own session → 403 NOT_IN_AGENT_GRANT; his session's secret request withholds both", async () => {
        for (const name of ['ALICE_KEY', 'PERSONAL_KEY']) {
          (await ctx.client.as(bruno).put(SCOPE, { secrets: ['WORKER_KEY', name] }, scopeOf(brunoRun.sessionId))).status(403).body().has('$.code', 'NOT_IN_AGENT_GRANT');
        }
        const names = await withheld(brunoRun.client, ['WORKER_KEY', 'ALICE_KEY', 'PERSONAL_KEY']);
        check(JSON.stringify(names) === JSON.stringify(['ALICE_KEY', 'PERSONAL_KEY']), "bruno's session withholds alice's secrets", names);
      });

      await ctx.step("alice's session holding her own secret cannot be shared with the workspace → 409 PERSONAL_SECRET_REQUIRES_PRIVATE_SESSION; it stays private", async () => {
        (await ctx.client.as(alice).put(SHARING, { mode: 'project' }, scopeOf(aliceRun.sessionId))).status(409).body().has('$.code', 'PERSONAL_SECRET_REQUIRES_PRIVATE_SESSION');
        const names = await withheld(aliceRun.client, ['ALICE_KEY', 'PERSONAL_KEY', 'OPEN_KEY']);
        check(JSON.stringify(names) === JSON.stringify(['OPEN_KEY']), 'the session still receives her secrets', names);
      });

      await ctx.step("a session she started holding her own secret keeps the starting session private: alice adds PERSONAL_KEY to it → 200; sharing the starting session → 409 PERSONAL_SECRET_REQUIRES_PRIVATE_SESSION naming the started session and PERSONAL_KEY", async () => {
        (await ctx.client.as(alice).put(SCOPE, { secrets: ['WORKER_KEY', 'PERSONAL_KEY'] }, scopeOf(aliceStarted.sessionId))).status(200);
        (await ctx.client.as(alice).put(SHARING, { mode: 'project' }, scopeOf(aliceStarter.sessionId)))
          .status(409).body().has('$.code', 'PERSONAL_SECRET_REQUIRES_PRIVATE_SESSION').has('$.session_id', aliceStarted.sessionId).has('$.secrets', ['PERSONAL_KEY']);
      });

      // A grant names an identifier without regard to case, so a value of hers
      // must not stand for a workspace value whose identifier differs only in case.
      await ctx.step("an identifier is hers only when every value it names, in any case, is hers: OWNER saves identifier case_key (CASE_SHARED_KEY) for everyone, alice sets her own CASE_KEY; alice adding CASE_KEY → 403 NOT_IN_AGENT_GRANT, the scope is unchanged and her session withholds CASE_SHARED_KEY", async () => {
        (await owner.post(SECRETS, { name: 'CASE_SHARED_KEY', identifier: 'case_key', value: 'case-shared-synthetic' }, { params })).status(200);
        (await ctx.client.as(alice).put(PERSONAL, { value: 'case-key-alice' }, { params: { ...params, name: 'CASE_KEY' } })).status(200);
        (await ctx.client.as(alice).put(SCOPE, { secrets: ['WORKER_KEY', 'ALICE_KEY', 'PERSONAL_KEY', 'CASE_KEY'] }, scopeOf(aliceRun.sessionId))).status(403).body().has('$.code', 'NOT_IN_AGENT_GRANT');
        (await ctx.client.as(alice).get(SCOPE, scopeOf(aliceRun.sessionId))).status(200).body().has('$.secrets_allowlist', ['WORKER_KEY', 'ALICE_KEY', 'PERSONAL_KEY']);
        const names = await withheld(aliceRun.client, ['CASE_KEY', 'CASE_SHARED_KEY']);
        check(JSON.stringify(names) === JSON.stringify(['CASE_KEY', 'CASE_SHARED_KEY']), 'the session receives neither value', names);
      });

      await ctx.step("a workspace value saved later under a case variant takes hers back out: alice adds her own LATE_KEY → 200 and her session holds it (the share refusal's 409 lists ALICE_KEY, LATE_KEY, PERSONAL_KEY); OWNER then saves identifier late_key (LATE_SHARED_KEY) for everyone → the 409 lists ALICE_KEY and PERSONAL_KEY only, and her session withholds LATE_KEY and LATE_SHARED_KEY", async () => {
        /** The identifiers the session holds through its person: the `secrets` of the 409 a share attempt gets. */
        const heldThroughHer = async () =>
          ((await ctx.client.as(alice).put(SHARING, { mode: 'project' }, scopeOf(aliceRun.sessionId))).status(409).json<{ secrets?: string[] }>().secrets ?? []);
        (await ctx.client.as(alice).put(PERSONAL, { value: 'late-key-alice' }, { params: { ...params, name: 'LATE_KEY' } })).status(200);
        (await ctx.client.as(alice).put(SCOPE, { secrets: ['WORKER_KEY', 'ALICE_KEY', 'PERSONAL_KEY', 'LATE_KEY'] }, scopeOf(aliceRun.sessionId))).status(200);
        const before = await heldThroughHer();
        check(JSON.stringify(before) === JSON.stringify(['ALICE_KEY', 'LATE_KEY', 'PERSONAL_KEY']), 'the session holds her LATE_KEY', before);
        (await owner.post(SECRETS, { name: 'LATE_SHARED_KEY', identifier: 'late_key', value: 'late-shared-synthetic' }, { params })).status(200);
        const after = await heldThroughHer();
        check(JSON.stringify(after) === JSON.stringify(['ALICE_KEY', 'PERSONAL_KEY']), 'the session holds neither LATE_KEY nor the workspace late_key', after);
        const names = await withheld(aliceRun.client, ['LATE_KEY', 'LATE_SHARED_KEY']);
        check(JSON.stringify(names) === JSON.stringify(['LATE_KEY', 'LATE_SHARED_KEY']), 'the session receives neither value', names);
      });

      // A Space shares the sessions in it with everyone who sees it: a session another person reaches so is not hers alone.
      await world.setFeature('session_groups', true);
      const spaceOf = async (client: Client, name: string) =>
        (await client.post(SPACES, { name }, { params })).status(201).json<{ group_id: string }>().group_id;
      const ownerSpace = await spaceOf(owner, 'Team space');
      (await owner.put(SPACE_SHARING, { visibility: 'project' }, { params: { ...params, groupId: ownerSpace } })).status(200);

      await ctx.step("a session another person reaches through a Space never takes her own secrets: alice files her other session into OWNER's workspace Space → 200; alice adding PERSONAL_KEY to it → 403 NOT_IN_AGENT_GRANT", async () => {
        (await ctx.client.as(alice).put(FILE_INTO_SPACE, { group_id: ownerSpace }, scopeOf(aliceSpaceRun.sessionId))).status(200);
        (await ctx.client.as(alice).put(SCOPE, { secrets: ['WORKER_KEY', 'PERSONAL_KEY'] }, scopeOf(aliceSpaceRun.sessionId))).status(403).body().has('$.code', 'NOT_IN_AGENT_GRANT');
      });

      await ctx.step("her session holding her own secrets is not filed into a Space another person sees → 409 PERSONAL_SECRET_REQUIRES_PRIVATE_SESSION listing ALICE_KEY and PERSONAL_KEY; it stays out of the Space", async () => {
        (await ctx.client.as(alice).put(FILE_INTO_SPACE, { group_id: ownerSpace }, scopeOf(aliceRun.sessionId)))
          .status(409).body().has('$.code', 'PERSONAL_SECRET_REQUIRES_PRIVATE_SESSION').has('$.secrets', ['ALICE_KEY', 'PERSONAL_KEY']);
      });

      await ctx.step("her own Space may hold it, but is not shared wider: alice files it into her private Space → 200; sharing that Space with the workspace → 409 PERSONAL_SECRET_REQUIRES_PRIVATE_SESSION, and with bruno → 409; taking the session out → 200", async () => {
        const aliceSpace = await spaceOf(ctx.client.as(alice), 'My space');
        (await ctx.client.as(alice).put(FILE_INTO_SPACE, { group_id: aliceSpace }, scopeOf(aliceRun.sessionId))).status(200);
        const sharing = { params: { ...params, groupId: aliceSpace } };
        (await ctx.client.as(alice).put(SPACE_SHARING, { visibility: 'project' }, sharing)).status(409).body().has('$.code', 'PERSONAL_SECRET_REQUIRES_PRIVATE_SESSION');
        (await ctx.client.as(alice).put(SPACE_SHARING, { visibility: 'private', member_ids: [bruno.userId] }, sharing)).status(409).body().has('$.code', 'PERSONAL_SECRET_REQUIRES_PRIVATE_SESSION');
        (await ctx.client.as(alice).put(FILE_INTO_SPACE, { group_id: null }, scopeOf(aliceRun.sessionId))).status(200);
      });

      await ctx.step('with no value shared with only some people, her own value still keeps the session private: OWNER shares ALICE_KEY with everyone; sharing her session → 409 PERSONAL_SECRET_REQUIRES_PRIVATE_SESSION listing PERSONAL_KEY', async () => {
        (await owner.post(SECRETS, { name: 'ALICE_KEY', shared_with: [] }, { params })).status(200);
        (await ctx.client.as(alice).put(SHARING, { mode: 'project' }, scopeOf(aliceRun.sessionId)))
          .status(409).body().has('$.code', 'PERSONAL_SECRET_REQUIRES_PRIVATE_SESSION').has('$.secrets', ['PERSONAL_KEY']);
      });

      await ctx.step("her own value of a secret the agent holds keeps a session private too: alice sets her own WORKER_KEY; sharing a session she added nothing to → 409 listing WORKER_KEY; after she narrows it to no secret → 200", async () => {
        (await ctx.client.as(alice).put(PERSONAL, { value: 'worker-key-alice' }, { params: { ...params, name: 'WORKER_KEY' } })).status(200);
        (await ctx.client.as(alice).put(SHARING, { mode: 'project' }, scopeOf(aliceShareRun.sessionId)))
          .status(409).body().has('$.code', 'PERSONAL_SECRET_REQUIRES_PRIVATE_SESSION').has('$.secrets', ['WORKER_KEY']);
        (await ctx.client.as(alice).put(SCOPE, { secrets: [] }, scopeOf(aliceShareRun.sessionId))).status(200);
        (await ctx.client.as(alice).put(SHARING, { mode: 'project' }, scopeOf(aliceShareRun.sessionId))).status(200);
      });
    } finally {
      await setFeatureAsOperator(ctx, project.id, 'path_access', null).catch(() => undefined);
      await world.close();
    }
  },
);
