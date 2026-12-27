/**
 * Which of a person's own files a session sees (Drive-style Access Plan A5.3,
 * A5.5; decisions AD12, AD24, AD25). Maps to spec §10b (DRIVE-11). A split
 * config is imported and `config_volume` is on. With `path_access` off a
 * create's `file_scope` list is refused (400 `file_scope_unavailable`),
 * `file_scope: null` answers exactly what a create without it answers, and the
 * default routes answer 404. With it on, a plain member saves a file scope per
 * agent (`PUT …/agents/:agent/file-scope`) and their own private session
 * reaches exactly the files of their folder its scope names: a write to a
 * picked file passes authorization, a third file of the same folder answers
 * 404. An empty scope reaches none of the folder; no scope reaches the whole
 * folder. The member's `Memory` folder stays in reach whatever the scope says
 * (AD25 clarification). A narrowed session that starts a goal through the
 * goals route is recorded as the goal's file scope source, so the goal's
 * owner session sees at most its files, plus the goal's own folder, which a
 * session of that goal always reaches and no other session does (every creator:
 * apps/api/src/__tests__/integration-session-file-scope-creators.test.ts).
 * When OWNER removes the member, the member's saved
 * defaults in the workspace go; OWNER's stay. The local profile has no drive storage: an authorized write answers
 * 503 `drive_storage_unavailable`, a refused one answers its refusal before
 * storage is touched. It also has no sandbox, so a create that passes the file
 * scope check answers its model or sandbox refusal; the stored scope and the
 * box's view are checked on a real sandbox. Every fixture is synthetic.
 */
import { randomUUID } from 'node:crypto';
import { flow } from '../core/flow';
import { asPlatformAdmin } from '../fixtures/enterprise-access';
import { setFeatureAsOperator } from '../fixtures/feature-flags';
import { OWN_FILES_AGENT as AGENT, boundSession, check, ownFilesWorld } from '../fixtures/own-files';

const IMPORT = '/v1/admin/api/projects/:id/config-volume/import';
const FEATURES = '/v1/admin/api/projects/:id/features';
const SESSIONS = '/v1/workspaces/:projectId/sessions';
const FILE_SCOPE = '/v1/workspaces/:projectId/agents/:agentName/file-scope';
const CONTENT = '/v1/drives/:driveId/files/content';
const FILES = '/v1/drives/:driveId/files';
const GOALS = '/v1/workspaces/:projectId/goals';

flow(
  'DRIVE-11',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 300_000,
    routes: [
      `POST ${IMPORT}`,
      `PUT ${FEATURES}`,
      `GET ${FILE_SCOPE}`,
      `PUT ${FILE_SCOPE}`,
      `POST ${SESSIONS}`,
      'GET /v1/drives',
      `GET ${FILES}`,
      `GET ${CONTENT}`,
      `PUT ${CONTENT}`,
      'POST /v1/accounts/tokens',
      `POST ${GOALS}`,
      'DELETE /v1/accounts/:accountId/members/:userId',
    ],
  },
  async (ctx) => {
    const { project, world, member } = await ownFilesWorld(ctx);
    const params = { projectId: project.id };
    const scopeParams = { projectId: project.id, agentName: AGENT };
    const person = ctx.client.as(member);
    try {
      await ctx.step('path_access off: a create with a file_scope list → 400 file_scope_unavailable; file_scope null answers exactly what a create without it answers; the default routes → 404', async () => {
        (await person.post(SESSIONS, { agent_name: AGENT, file_scope: ['a.md'] }, { params })).status(400).body().has('$.code', 'file_scope_unavailable');
        const without = await person.post(SESSIONS, { agent_name: AGENT }, { params });
        const withNull = await person.post(SESSIONS, { agent_name: AGENT, file_scope: null }, { params });
        for (const r of [without, withNull]) {
          const made = r.json<{ session_id?: string }>()?.session_id;
          if (made) world.sessions.push(made);
        }
        const shape = (r: typeof without) => ({ status: r.statusCode, code: r.json<{ code?: string }>()?.code ?? null, file_scope: r.json<{ metadata?: { file_scope?: unknown } }>()?.metadata?.file_scope ?? null });
        check(JSON.stringify(shape(withNull)) === JSON.stringify(shape(without)), 'file_scope null answers what a create without it answers', { without: shape(without), withNull: shape(withNull) });
        check(withNull.json<{ code?: string }>()?.code !== 'file_scope_unavailable', 'file_scope null is not refused', withNull.text());
        (await person.get(FILE_SCOPE, { params: scopeParams })).status(404);
        (await person.put(FILE_SCOPE, { file_scope: ['a.md'] }, { params: scopeParams })).status(404);
      });

      await ctx.step('the operator turns path_access on → 200', async () => {
        (await asPlatformAdmin(ctx).put(FEATURES, { feature: 'path_access', enabled: true }, { params: { id: project.id } })).status(200).body().has('$.enabled', true);
      });

      await ctx.step("the member saves a file scope for the agent → 200, normalized; it reads back; OWNER's own default for the agent stays the rule (none of the files, AD84)", async () => {
        (await person.get(FILE_SCOPE, { params: scopeParams })).status(200).body().has('$.agent_name', AGENT).has('$.file_scope', []).has('$.updated_at', null);
        const saved = (await person.put(FILE_SCOPE, { file_scope: ['notes/', '/plan.md', 'notes'] }, { params: scopeParams })).status(200);
        saved.body().has('$.file_scope', ['notes', 'plan.md']);
        check(typeof saved.json<{ updated_at: unknown }>().updated_at === 'string', 'updated_at is set', saved.text());
        (await person.get(FILE_SCOPE, { params: scopeParams })).status(200).body().has('$.file_scope', ['notes', 'plan.md']);
        (await ctx.client.as(ctx.P.OWNER).get(FILE_SCOPE, { params: scopeParams })).status(200).body().has('$.file_scope', []).has('$.updated_at', null);
      });

      await ctx.step('a path outside the folder → 400 invalid_file_scope; an empty list saves none of the files; null saves the whole folder (AD84)', async () => {
        (await person.put(FILE_SCOPE, { file_scope: ['../other/secret.md'] }, { params: scopeParams })).status(400).body().has('$.code', 'invalid_file_scope');
        (await person.put(FILE_SCOPE, { file_scope: [] }, { params: scopeParams })).status(200).body().has('$.file_scope', []);
        const all = (await person.put(FILE_SCOPE, { file_scope: null }, { params: scopeParams })).status(200);
        all.body().has('$.file_scope', null);
        check(typeof all.json<{ updated_at: unknown }>().updated_at === 'string', 'the whole folder is saved', all.text());
        (await person.get(FILE_SCOPE, { params: scopeParams })).status(200).body().has('$.file_scope', null);
      });

      await ctx.step('a create with a path outside the folder, or a file_scope that is not a list → 400 invalid_file_scope; a valid one passes the check', async () => {
        (await person.post(SESSIONS, { agent_name: AGENT, file_scope: ['../other/secret.md'] }, { params })).status(400).body().has('$.code', 'invalid_file_scope');
        (await person.post(SESSIONS, { agent_name: AGENT, file_scope: 'all' }, { params })).status(400);
        const passed = await person.post(SESSIONS, { agent_name: AGENT, file_scope: ['a.md', 'b.md'] }, { params });
        const code = passed.json<{ code?: string }>()?.code;
        check(code !== 'invalid_file_scope' && code !== 'file_scope_unavailable', 'the file scope check passes', passed.text());
        const created = passed.json<{ session_id?: string }>()?.session_id;
        if (created) world.sessions.push(created);
      });

      let own = '';
      let driveId = '';
      await ctx.step("the member's session with file scope [a.md, b.md] keeps their folder → 200 with personalFolder", async () => {
        const drive = (await person.get('/v1/drives', { query: { projectId: project.id } })).status(200).json<{ drives: Array<{ driveId: string; personalFolder: string | null }> }>().drives[0]!;
        driveId = drive.driveId;
        own = drive.personalFolder ?? '';
        check(own.startsWith('/Users/'), 'the member has a personal folder', drive);
        const picked = await boundSession(ctx, world, member, member.userId!, { file_scope: { paths: ['a.md', 'b.md'], from: 'session' } });
        const seen = (await picked.client.get('/v1/drives', { query: { projectId: project.id } })).status(200).json<{ drives: Array<{ personalFolder: string | null }> }>().drives[0]!;
        check(seen.personalFolder === own, 'the session names the same folder', seen);

        const put = (client: typeof picked.client, path: string) =>
          client.put(CONTENT, '# synthetic\n', { params: { driveId }, query: { path }, headers: { 'content-type': 'application/octet-stream' }, raw: true });
        for (const file of ['a.md', 'b.md']) {
          const r = await put(picked.client, `${own}/${file}`);
          r.status([200, 503]);
          if (r.statusCode === 503) r.body().has('$.code', 'drive_storage_unavailable');
        }
        (await put(picked.client, `${own}/c.md`)).status(404);
        (await picked.client.get(CONTENT, { params: { driveId }, query: { path: `${own}/c.md` } })).status(404);
      });

      await ctx.step('an empty file scope reaches none of the folder (404); no file scope reaches the whole folder', async () => {
        const none = await boundSession(ctx, world, member, member.userId!, { file_scope: { paths: [], from: 'session' } });
        const put = (client: typeof none.client, path: string) =>
          client.put(CONTENT, '# synthetic\n', { params: { driveId }, query: { path }, headers: { 'content-type': 'application/octet-stream' }, raw: true });
        (await put(none.client, `${own}/a.md`)).status(404);
        const whole = await boundSession(ctx, world, member, member.userId!, {});
        const r = await put(whole.client, `${own}/c.md`);
        r.status([200, 503]);
        if (r.statusCode === 503) r.body().has('$.code', 'drive_storage_unavailable');
      });

      await ctx.step("the member's Memory folder stays in reach of a narrowed and an empty scope: it lists at their level and a write to it passes authorization; a file or folder beside it → 404", async () => {
        for (const paths of [['a.md'], []]) {
          const narrowed = await boundSession(ctx, world, member, member.userId!, { file_scope: { paths, from: 'session' } });
          const put = (path: string) =>
            narrowed.client.put(CONTENT, '# synthetic memory\n', { params: { driveId }, query: { path }, headers: { 'content-type': 'application/octet-stream' }, raw: true });
          const w = await put(`${own}/Memory/synthetic-${paths.length}.md`);
          w.status([200, 503]);
          if (w.statusCode === 503) w.body().has('$.code', 'drive_storage_unavailable');
          (await narrowed.client.get(FILES, { params: { driveId }, query: { path: `${own}/Memory` } })).status(200).body().has('$.access', 'manage');
          const names = (await narrowed.client.get(FILES, { params: { driveId }, query: { path: own } })).status(200).json<{ entries: Array<{ name: string }> }>().entries.map((e) => e.name);
          check(names.includes('Memory') && !names.includes('c.md'), 'the folder lists Memory and no other file', names);
          (await put(`${own}/c.md`)).status(404);
          (await put(`${own}/Memory.md`)).status(404);
          (await narrowed.client.get(FILES, { params: { driveId }, query: { path: `${own}/notes` } })).status(404);
        }
      });

      await ctx.step('a session-bound credential cannot read or save a default → 403', async () => {
        const session = await boundSession(ctx, world, member, member.userId!, {});
        (await session.client.get(FILE_SCOPE, { params: scopeParams })).status(403);
        (await session.client.put(FILE_SCOPE, { file_scope: ['a.md'] }, { params: scopeParams })).status(403);
      });

      await ctx.step("a narrowed session starts a goal through the goals route → 201 (503 drive_storage_unavailable and no goal without drive storage): the goal names that session as its file scope source, so its owner session sees at most the session's files; a goal the member starts with no session names none", async () => {
        await setFeatureAsOperator(ctx, project.id, 'reminders', true);
        await setFeatureAsOperator(ctx, project.id, 'goals', true);
        const source = async (goalId: string) =>
          (await world.db.query<{ from: string | null }>(`SELECT setup->>'file_scope_from' AS "from" FROM kortix.project_goals WHERE goal_id = $1`, [goalId])).rows[0]?.from ?? null;
        const brief = () => `Publish the synthetic report ${randomUUID().slice(0, 6)}\nFrom a narrowed chat.`;
        const narrowed = await boundSession(ctx, world, member, member.userId!, { file_scope: { paths: ['a.md'], from: 'session' } });
        const fromChat = randomUUID();
        // The goal makes its own folder in Files first (AD25 clarification, round 8): without drive storage (the local profile) it answers 503 and makes no goal.
        const made = await narrowed.client.post(GOALS, { goal_id: fromChat, brief: brief(), agent: AGENT }, { params, timeoutMs: 60_000 });
        made.status([201, 503]);
        if (made.statusCode === 503) {
          made.body().has('$.code', 'drive_storage_unavailable');
          check((await source(fromChat)) === null, 'no goal is made', await source(fromChat));
        } else {
          made.body().has('$.goal.goal_id', fromChat);
          check((await source(fromChat)) === narrowed.sessionId, 'the goal names the narrowed session', await source(fromChat));
        }
        const fromPerson = randomUUID();
        (await person.post(GOALS, { goal_id: fromPerson, brief: brief(), agent: AGENT }, { params, timeoutMs: 60_000 })).status(201);
        check((await source(fromPerson)) === null, 'a goal with no session names no source', await source(fromPerson));
      });

      await ctx.step("a session of the goal keeps the goal's own folder in reach (AD25 clarification): a write there passes authorization, another goal's folder and c.md → 404; a session with the same picks and no goal → 404 there", async () => {
        const goalFolder = `Goals/synthetic-${randomUUID().slice(0, 6)}`;
        const ofGoal = await boundSession(ctx, world, member, member.userId!, { file_scope: { paths: ['a.md'], from: 'parent', goal_folder: goalFolder } });
        const ofNoGoal = await boundSession(ctx, world, member, member.userId!, { file_scope: { paths: ['a.md'], from: 'parent' } });
        const put = (client: typeof ofGoal.client, path: string) =>
          client.put(CONTENT, '# synthetic\n', { params: { driveId }, query: { path }, headers: { 'content-type': 'application/octet-stream' }, raw: true });
        const passed = await put(ofGoal.client, `${own}/${goalFolder}/notes.md`);
        passed.status([200, 503]);
        if (passed.statusCode === 503) passed.body().has('$.code', 'drive_storage_unavailable');
        (await put(ofGoal.client, `${own}/Goals/another-goal/notes.md`)).status(404);
        (await put(ofGoal.client, `${own}/c.md`)).status(404);
        (await put(ofNoGoal.client, `${own}/${goalFolder}/notes.md`)).status(404);
      });

      await ctx.step("OWNER removes the member (DELETE …/members/:userId → 200): the member's saved defaults in the workspace are gone; OWNER's own stays", async () => {
        const owner = ctx.client.as(ctx.P.OWNER);
        const saved = async (userId: string) =>
          (await world.db.query<{ n: number }>('SELECT count(*)::int AS n FROM kortix.agent_file_defaults WHERE project_id = $1 AND user_id = $2', [project.id, userId])).rows[0]!.n;
        (await person.put(FILE_SCOPE, { file_scope: ['a.md'] }, { params: scopeParams })).status(200);
        (await owner.put(FILE_SCOPE, { file_scope: ['plan.md'] }, { params: scopeParams })).status(200);
        check((await saved(member.userId!)) === 1, "the member's default is saved", await saved(member.userId!));
        (await owner.del('/v1/accounts/:accountId/members/:userId', { params: { accountId: world.accountId, userId: member.userId! } })).status(200).body().has('$.ok', true);
        check((await saved(member.userId!)) === 0, "the member's defaults are gone", await saved(member.userId!));
        (await owner.get(FILE_SCOPE, { params: scopeParams })).status(200).body().has('$.file_scope', ['plan.md']);
        (await owner.put(FILE_SCOPE, { file_scope: null }, { params: scopeParams })).status(200);
      });
    } finally {
      for (const flag of ['path_access', 'goals', 'reminders'] as const) await setFeatureAsOperator(ctx, project.id, flag, null).catch(() => undefined);
      await world.close();
    }
  },
);

