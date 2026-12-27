import { flow } from '../core/flow';
import type { FlowContext } from '../core/types';
import { openFlowDb, seedTurnSession } from '../fixtures/turn-end';

/** sha256 hex the daemon sends for a call (`permissionArgsHash`): any 64 hex digits name one call. */
const PUSH_HASH = 'b'.repeat(64);
const asksRoute = '/v1/workspaces/:projectId/asks';
const answerRoute = '/v1/workspaces/:projectId/asks/:askId/answer';

interface Ask {
  id: string;
  kind: string;
  session_id: string;
  surface_session_id: string;
  request_id: string;
  title: string;
  agent_name: string | null;
}

async function team(ctx: FlowContext) {
  const t = await ctx.fixtures.team();
  const project = await t.project();
  const launcher = await t.addMember('member');
  const other = await t.addMember('member');
  await t.grantProjectRole(project.id, launcher.userId!, 'member');
  await t.grantProjectRole(project.id, other.userId!, 'member');
  return { team: t, project, launcher, other };
}

flow(
  'SESS-63',
  {
    domain: 'sessions',
    requires: ['database'],
    routes: [
      'POST /v1/workspaces/:projectId/turn-permission',
      'POST /v1/workspaces/:projectId/turn-question',
      'GET /v1/workspaces/:projectId/asks',
      'POST /v1/workspaces/:projectId/asks/:askId/answer',
    ],
  },
  async (ctx) => {
    const { team: t, project, launcher, other } = await team(ctx);
    const db = await openFlowDb(ctx.env);
    const watched = await seedTurnSession(ctx, db, { projectId: project.id, accountId: t.id, creator: launcher });
    const unattended = await seedTurnSession(ctx, db, {
      projectId: project.id,
      accountId: t.id,
      creator: launcher,
      metadata: { source: 'trigger:nightly' },
    });
    // The launcher is a plain member, and a member may run only an agent
    // granted to them or My Kortix. An answer or an approval runs the session's
    // agent, so the answer route checks that, as POST /prompts does: the
    // sessions run My Kortix, an agent this launcher may start.
    await db.query("UPDATE kortix.project_sessions SET agent_name = 'mykortix' WHERE session_id = ANY($1::text[])", [[watched.sessionId, unattended.sessionId]]);
    const params = { projectId: project.id };
    const relayPermission = (requestId: string, session = watched) =>
      session.sandbox.post(
        '/v1/workspaces/:projectId/turn-permission',
        {
          session_id: session.sessionId,
          request_id: requestId,
          runtime_session_id: 'ses_root',
          permission: 'bash',
          patterns: ['git push origin main'],
          tool: 'bash',
          args_hash: PUSH_HASH,
          args: { command: 'git push origin main' },
        },
        { params },
      );
    const asksOf = async (who: typeof launcher, query: Record<string, string> = {}) => {
      const r = await ctx.client.as(who).get(asksRoute, { params, query });
      r.status(200);
      return r.json<{ asks: Ask[] }>().asks;
    };
    let permissionAskId = '';
    try {
      await ctx.step('the sandbox relays a permission ask → 200 with a live window; a retry stores nothing new', async () => {
        (await relayPermission('perm_sess63')).status(200).body().has('$.live_wait_ms', 180_000);
        (await relayPermission('perm_sess63')).status(200).body().has('$.notified', false);
      });

      await ctx.step('the launcher lists it once, titled with the command, on its own session; another member lists nothing', async () => {
        const asks = (await asksOf(launcher)).filter((a) => a.session_id === watched.sessionId);
        if (asks.length !== 1) throw new Error(`expected one ask, got ${JSON.stringify(asks)}`);
        const [ask] = asks;
        if (ask!.kind !== 'permission' || ask!.title !== 'bash: git push origin main' || ask!.surface_session_id !== watched.sessionId) {
          throw new Error(JSON.stringify(ask));
        }
        // The bot that asks: the agent of the surface session.
        const { rows } = await db.query('SELECT agent_name FROM kortix.project_sessions WHERE session_id = $1', [watched.sessionId]);
        if (ask!.agent_name !== (rows[0]?.agent_name ?? null)) throw new Error(`agent_name ${ask!.agent_name}, want ${rows[0]?.agent_name}`);
        permissionAskId = ask!.id;
        const onSession = await asksOf(launcher, { surface_session_id: watched.sessionId });
        if (onSession.map((a) => a.id).join() !== permissionAskId) throw new Error(JSON.stringify(onSession));
        if ((await asksOf(other)).some((a) => a.id === permissionAskId)) throw new Error('another member sees the ask');
      });

      await ctx.step('the agent cannot decide its own ask (403); another member cannot (403); a bad reply is 400', async () => {
        (await watched.sandbox.post(answerRoute, { reply: 'once' }, { params: { ...params, askId: permissionAskId } }))
          .status(403);
        (await ctx.client.as(other).post(answerRoute, { reply: 'once' }, { params: { ...params, askId: permissionAskId } }))
          .status(403);
        (await ctx.client.as(launcher).post(answerRoute, { reply: 'sometimes' }, { params: { ...params, askId: permissionAskId } }))
          .status(400);
      });

      await ctx.step('the launcher approves it once → 200; a second decision → 409; it leaves the list', async () => {
        (await ctx.client.as(launcher).post(answerRoute, { reply: 'once' }, { params: { ...params, askId: permissionAskId } }))
          .status(200);
        (await ctx.client.as(launcher).post(answerRoute, { reply: 'reject' }, { params: { ...params, askId: permissionAskId } }))
          .status(409);
        if ((await asksOf(launcher)).some((a) => a.id === permissionAskId)) throw new Error('a decided ask is still listed');
      });

      await ctx.step("the agent's re-run of the same call runs (approved), once; the next re-run asks again", async () => {
        (await relayPermission('perm_sess63_rerun')).status(200).body().has('$.approved', true);
        const again = await relayPermission('perm_sess63_rerun2');
        again.status(200).body().has('$.live_wait_ms', 180_000);
        if (again.json<{ approved?: boolean }>().approved) throw new Error('one approval ran two calls');
      });

      await ctx.step('in an unattended session an ask parks at once (live_wait_ms 0) and waits in the list', async () => {
        (await relayPermission('perm_sess63_trigger', unattended)).status(200).body().has('$.live_wait_ms', 0);
        const question = await unattended.sandbox.post(
          '/v1/workspaces/:projectId/turn-question',
          {
            session_id: unattended.sessionId,
            request_id: 'que_sess63',
            runtime_session_id: 'ses_root',
            parkable: true,
            questions: [{ question: 'Which region?', header: 'Region', options: [{ label: 'eu-west-1' }, { label: 'us-east-1' }] }],
          },
          { params },
        );
        question.status(200).body().has('$.live_wait_ms', 0);
        const kinds = (await asksOf(launcher)).filter((a) => a.session_id === unattended.sessionId).map((a) => a.kind).sort();
        if (kinds.join() !== 'permission,question') throw new Error(JSON.stringify(kinds));
      });

      await ctx.step('the launcher answers the parked question → 200; a second answer → 409; a malformed answer → 400', async () => {
        const ask = (await asksOf(launcher)).find((a) => a.kind === 'question' && a.session_id === unattended.sessionId)!;
        (await ctx.client.as(launcher).post(answerRoute, { answers: 'eu-west-1' }, { params: { ...params, askId: ask.id } }))
          .status(400);
        (await ctx.client.as(launcher).post(answerRoute, { answers: [['eu-west-1']] }, { params: { ...params, askId: ask.id } }))
          .status(200);
        (await ctx.client.as(launcher).post(answerRoute, { answers: [['us-east-1']] }, { params: { ...params, askId: ask.id } }))
          .status(409);
      });

      await ctx.step('an unknown ask id → 400; a connector approval is decided on its own route → 400', async () => {
        (await ctx.client.as(launcher).post(answerRoute, { reply: 'once' }, { params: { ...params, askId: 'nonsense' } })).status(400);
        (await ctx.client.as(launcher).post(answerRoute, { decision: 'approve' }, { params: { ...params, askId: 'approval:00000000-0000-0000-0000-000000000000' } }))
          .status(400)
          .body()
          .has('$.code', 'USE_APPROVALS_ROUTE');
      });
    } finally {
      await watched.cleanup();
      await unattended.cleanup();
      await db.end();
    }
  },
);

flow(
  'SESS-67',
  {
    domain: 'sessions',
    requires: ['database'],
    routes: [
      'POST /v1/workspaces/:projectId/turn-question',
      'POST /v1/workspaces/:projectId/turn-permission',
      'GET /v1/workspaces/:projectId/asks',
      'POST /v1/workspaces/:projectId/asks/:askId/answer',
      'PATCH /v1/accounts/:accountId/iam/session-oversight',
      'GET /v1/workspaces/:projectId/sessions/:sessionId',
    ],
    timeoutMs: 120_000,
  },
  async (ctx) => {
    const t = await ctx.fixtures.team({ enterprise: true });
    const project = await t.project();
    const admin = await t.addMember('admin');
    const author = await t.addMember('member');
    await t.grantProjectRole(project.id, author.userId!, 'member');
    const db = await openFlowDb(ctx.env);
    const parked = await seedTurnSession(ctx, db, {
      projectId: project.id,
      accountId: t.id,
      creator: author,
      visibility: 'private',
      metadata: { source: 'trigger:nightly' },
    });
    const params = { projectId: project.id };
    const owner = ctx.client.as(ctx.P.OWNER);
    const setOversight = (enabled: boolean) =>
      owner.patch('/v1/accounts/:accountId/iam/session-oversight', { enabled }, { params: { accountId: t.id } });
    const asksOf = async (who: typeof author) => {
      const r = await ctx.client.as(who).get(asksRoute, { params });
      r.status(200);
      return r.json<{ asks: Ask[] }>().asks.filter((a) => a.session_id === parked.sessionId);
    };
    const answeredAt = async (requestId: string) =>
      (await db.query('SELECT answered_at FROM kortix.session_pending_questions WHERE session_id = $1 AND request_id = $2', [parked.sessionId, requestId]))
        .rows[0]?.answered_at ?? null;
    const eventually = async (label: string, check: () => Promise<boolean>) => {
      const deadline = Date.now() + 25_000;
      while (Date.now() < deadline) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      throw new Error(`SESS-67: ${label} did not hold within 25 s`);
    };
    try {
      await ctx.step("a member's private session parks a question and a permission ask", async () => {
        (await parked.sandbox.post('/v1/workspaces/:projectId/turn-question', {
          session_id: parked.sessionId,
          request_id: 'que_sess67',
          runtime_session_id: 'ses_root',
          parkable: true,
          questions: [{ question: 'Ship it?', header: 'Ship', options: [{ label: 'Yes' }, { label: 'No' }] }],
        }, { params })).status(200).body().has('$.live_wait_ms', 0);
        (await parked.sandbox.post('/v1/workspaces/:projectId/turn-permission', {
          session_id: parked.sessionId,
          request_id: 'perm_sess67',
          runtime_session_id: 'ses_root',
          permission: 'bash',
          patterns: ['git push origin main'],
          tool: 'bash',
          args_hash: PUSH_HASH,
          args: { command: 'git push origin main' },
        }, { params })).status(200).body().has('$.live_wait_ms', 0);
        const kinds = (await asksOf(author)).map((a) => a.kind).sort().join();
        if (kinds !== 'permission,question') throw new Error(`the owner lists ${kinds}`);
      });

      await ctx.step('with oversight off, an admin lists none of its asks and cannot answer one (403 ASK_SESSION_NOT_VISIBLE, nothing recorded)', async () => {
        if ((await asksOf(admin)).length !== 0) throw new Error('an admin lists the asks of a private session it cannot open');
        const [question, permission] = ['question', 'permission'].map((kind) => `${kind}:`);
        const ids = (await asksOf(author)).map((a) => a.id);
        const questionId = ids.find((id) => id.startsWith(question!))!;
        const permissionId = ids.find((id) => id.startsWith(permission!))!;
        (await ctx.client.as(admin).post(answerRoute, { answers: [['Yes']] }, { params: { ...params, askId: questionId } }))
          .status(403).body().has('$.code', 'ASK_SESSION_NOT_VISIBLE');
        (await ctx.client.as(admin).post(answerRoute, { dismiss: true }, { params: { ...params, askId: questionId } }))
          .status(403).body().has('$.code', 'ASK_SESSION_NOT_VISIBLE');
        (await ctx.client.as(admin).post(answerRoute, { reply: 'once' }, { params: { ...params, askId: permissionId } }))
          .status(403).body().has('$.code', 'ASK_SESSION_NOT_VISIBLE');
        if ((await answeredAt('que_sess67')) !== null) throw new Error('a refused answer closed the question');
        if ((await asksOf(author)).length !== 2) throw new Error('a refused decision took an ask off the owner\'s list');
      });

      await ctx.step('with oversight on, the admin reads the session (200) but still lists none of its asks and cannot answer one (403 ASK_SESSION_NOT_VISIBLE, nothing recorded): oversight reads the chat only', async () => {
        (await setOversight(true)).status(200).body().has('$.enabled', true);
        await eventually('oversight opens the session to the admin', async () =>
          (await ctx.client.as(admin).get('/v1/workspaces/:projectId/sessions/:sessionId', { params: { ...params, sessionId: parked.sessionId } })).statusCode === 200);
        if ((await asksOf(admin)).length !== 0) throw new Error('an admin under oversight lists the asks of a private session');
        const questionId = (await asksOf(author)).find((a) => a.kind === 'question')!.id;
        (await ctx.client.as(admin).post(answerRoute, { answers: [['Yes']] }, { params: { ...params, askId: questionId } }))
          .status(403).body().has('$.code', 'ASK_SESSION_NOT_VISIBLE');
        if ((await answeredAt('que_sess67')) !== null) throw new Error('a refused answer closed the question');
        const { rows } = await db.query(
          "SELECT 1 FROM kortix.session_lifecycle_commands WHERE session_id = $1 AND idempotency_key = $2",
          [parked.sessionId, `question:${parked.sessionId}:que_sess67`],
        );
        if (rows.length !== 0) throw new Error(`a refused answer queued a delivery: ${JSON.stringify(rows)}`);
      });
    } finally {
      await setOversight(false).catch(() => {});
      await parked.cleanup();
      await db.end();
    }
  },
);

flow(
  'SESS-73',
  {
    domain: 'sessions',
    requires: ['database'],
    routes: [
      'POST /v1/workspaces/:projectId/turn-question',
      'POST /v1/workspaces/:projectId/turn-permission',
      'GET /v1/workspaces/:projectId/asks',
      'POST /v1/workspaces/:projectId/asks/:askId/answer',
      'GET /v1/workspaces/:projectId/sessions/:sessionId/question',
    ],
  },
  async (ctx) => {
    const { team: t, project, launcher } = await team(ctx);
    const db = await openFlowDb(ctx.env);
    const parked = await seedTurnSession(ctx, db, {
      projectId: project.id,
      accountId: t.id,
      creator: launcher,
      metadata: { source: 'trigger:nightly' },
    });
    await db.query("UPDATE kortix.project_sessions SET agent_name = 'mykortix' WHERE session_id = $1", [parked.sessionId]);
    const params = { projectId: project.id };
    const sessionParams = { ...params, sessionId: parked.sessionId };
    const questionRoute = '/v1/workspaces/:projectId/sessions/:sessionId/question';
    const outsider = ctx.client.as(ctx.P.NONMEMBER);
    const relayQuestion = (requestId: string) =>
      parked.sandbox.post(
        '/v1/workspaces/:projectId/turn-question',
        {
          session_id: parked.sessionId,
          request_id: requestId,
          runtime_session_id: 'ses_root',
          parkable: true,
          questions: [{ question: 'Which region?', header: 'Region', options: [{ label: 'eu-west-1' }, { label: 'us-east-1' }] }],
        },
        { params },
      );
    // Review reads every ask; the session reads the asks shown on it (`surface_session_id`).
    const asksOf = async (query: Record<string, string> = {}) => {
      const r = await ctx.client.as(launcher).get(asksRoute, { params, query });
      r.status(200);
      return r.json<{ asks: Array<Ask & { review_url?: string }> }>().asks.filter((a) => a.session_id === parked.sessionId);
    };
    // A Review link: this workspace's Review page, with the ask's id selected.
    const reviewIdOf = (url: string | undefined): string => {
      if (!url) throw new Error('review_url is missing');
      const parsed = new URL(url);
      if (parsed.pathname !== `/workspaces/${project.id}/review`) throw new Error(`review_url path ${parsed.pathname}`);
      return parsed.searchParams.get('id') ?? '';
    };
    const links = new Map<string, string>();
    let questionId = '';
    try {
      await ctx.step('the sandbox parks a question and a permission ask; each relay answers the Review link the agent reads', async () => {
        const question = await relayQuestion('que_sess73_a');
        question.status(200).body().has('$.live_wait_ms', 0);
        const permission = await parked.sandbox.post(
          '/v1/workspaces/:projectId/turn-permission',
          {
            session_id: parked.sessionId,
            request_id: 'perm_sess73',
            runtime_session_id: 'ses_root',
            permission: 'bash',
            patterns: ['git push origin main'],
            tool: 'bash',
            args_hash: PUSH_HASH,
            args: { command: 'git push origin main' },
          },
          { params },
        );
        permission.status(200).body().has('$.live_wait_ms', 0);
        for (const [kind, res] of [['question', question], ['permission', permission]] as const) {
          const url = res.json<{ review_url?: string }>().review_url ?? '';
          const id = reviewIdOf(url);
          if (!id.startsWith(`${kind}:`)) throw new Error(`${kind} review_url ${url}`);
          links.set(id, url);
          if (kind === 'question') questionId = id;
        }
      });

      await ctx.step('GET /asks gives every ask a review_url that names it: the same link the agent read', async () => {
        const asks = await asksOf();
        if (asks.length !== 2) throw new Error(`expected two asks, got ${JSON.stringify(asks)}`);
        for (const ask of asks) {
          if (reviewIdOf(ask.review_url) !== ask.id) throw new Error(`${ask.id} links ${ask.review_url}`);
          if (links.get(ask.id) !== ask.review_url) throw new Error(`${ask.id}: the agent read ${links.get(ask.id)}, the list says ${ask.review_url}`);
        }
      });

      await ctx.step('a member of another workspace opening the link reads and decides nothing: the asks list, the answer and the session question → 403 workspace_access_denied', async () => {
        // The workspace fence refuses before any route reads the ask.
        for (const res of [
          await outsider.get(asksRoute, { params }),
          await outsider.post(answerRoute, { answers: [['eu-west-1']] }, { params: { ...params, askId: questionId } }),
          await outsider.get(questionRoute, { params: sessionParams }),
        ]) {
          res.status(403).body().has('$.code', 'workspace_access_denied');
        }
        (await ctx.client.as(launcher).get(questionRoute, { params: sessionParams })).status(200).body().has('$.question.request_id', 'que_sess73_a');
      });

      await ctx.step("answered from Review → 200: it leaves the session's asks and the session's question closes; a second answer → 409", async () => {
        (await ctx.client.as(launcher).post(answerRoute, { answers: [['eu-west-1']] }, { params: { ...params, askId: questionId } })).status(200);
        if ((await asksOf({ surface_session_id: parked.sessionId })).some((a) => a.id === questionId)) throw new Error('the session still shows the answered question');
        const read = await ctx.client.as(launcher).get(questionRoute, { params: sessionParams });
        read.status(200);
        if (read.json<{ question: unknown }>().question !== null) throw new Error(`the session still waits: ${JSON.stringify(read.json())}`);
        (await ctx.client.as(launcher).post(answerRoute, { answers: [['us-east-1']] }, { params: { ...params, askId: questionId } }))
          .status(409).body().has('$.code', 'ALREADY_ANSWERED');
      });

      await ctx.step('a second question answered on the session → 200: it leaves Review, and answering it from its Review link → 409', async () => {
        const second = reviewIdOf((await relayQuestion('que_sess73_b')).json<{ review_url?: string }>().review_url);
        if (!(await asksOf({ surface_session_id: parked.sessionId })).some((a) => a.id === second)) throw new Error('the session does not show the second question');
        (await ctx.client.as(launcher).post(answerRoute, { answers: [['us-east-1']] }, { params: { ...params, askId: second } })).status(200);
        if ((await asksOf()).some((a) => a.id === second)) throw new Error('Review still lists a question answered on the session');
        (await ctx.client.as(launcher).post(answerRoute, { answers: [['eu-west-1']] }, { params: { ...params, askId: second } }))
          .status(409).body().has('$.code', 'ALREADY_ANSWERED');
      });
    } finally {
      await parked.cleanup();
      await db.end();
    }
  },
);
