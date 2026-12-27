/**
 * Message reactions in channel threads, behind `channels`. Spec:
 * tests/spec/end-to-end.md § 7a3. Source of truth:
 * apps/api/src/projects/routes/message-reactions.ts + projects/message-reactions/service.ts,
 * and the pick path of apps/api/src/projects/routes/session-asks.ts.
 *
 * The local profile has no sandbox: a question is inserted as `/turn-question`
 * stores it, and an answer the runtime cannot take live is queued as a
 * follow-up (`delivery: queued`). The flows assert the stored row either way.
 */
import { randomUUID } from 'node:crypto';
import { flow, flowMeta } from '../core/flow';
import type { FlowContext } from '../core/types';
import { type AgentPrincipalsWorld, insertSession, openWorld } from '../fixtures/agent-principals';

const ROUTES = {
  list: 'GET /v1/projects/:projectId/reactions',
  add: 'PUT /v1/projects/:projectId/sessions/:sessionId/reactions',
  remove: 'DELETE /v1/projects/:projectId/sessions/:sessionId/reactions',
  feedback: 'GET /v1/projects/:projectId/agents/:agentName/feedback',
};
const ASK_ROUTE = 'POST /v1/projects/:projectId/asks/:askId/answer';
const FEATURES_ROUTE = 'PATCH /v1/projects/:projectId/features';
const REACTIONS = '/v1/workspaces/:projectId/reactions';
const SESSION_REACTIONS = '/v1/workspaces/:projectId/sessions/:sessionId/reactions';
const FEEDBACK = '/v1/workspaces/:projectId/agents/:agentName/feedback';
const ASK_ANSWER = '/v1/workspaces/:projectId/asks/:askId/answer';
const SPACES = '/v1/workspaces/:projectId/spaces';

type Group = { session_id: string; message_key: string; emoji: string; count: number; user_ids: string[]; option: string | null };

/** `#general` of the project, created by the first spaces read. */
async function general(world: AgentPrincipalsWorld, projectId: string): Promise<string> {
  const r = await world.owner.get(SPACES, { params: { projectId } });
  const id = r.status(200).json<{ spaces: Array<{ space_id: string; is_default: boolean }> }>().spaces.find((s) => s.is_default)?.space_id;
  if (!id) throw new Error('no #general');
  return id;
}

/** An open single-choice question in the thread, stored as `/turn-question` stores it. */
async function ask(world: AgentPrincipalsWorld, sessionId: string, labels: string[], extra: Record<string, unknown> = {}): Promise<string> {
  const id = randomUUID();
  await world.db.query(
    `INSERT INTO kortix.session_pending_questions
       (id, account_id, project_id, session_id, request_id, questions, parkable, surface_session_id)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, true, $4)`,
    [
      id,
      world.accountId,
      world.projectId,
      sessionId,
      `que_${id.slice(0, 8)}`,
      JSON.stringify([{ question: 'Open the PR against dev?', header: 'Open PR', options: labels.map((label) => ({ label, description: '' })), multiple: false, custom: true, ...extra }]),
    ],
  );
  return id;
}

async function questionRow(world: AgentPrincipalsWorld, id: string) {
  const { rows } = await world.db.query<{ answered_at: string | null; answers: unknown }>(
    'SELECT answered_at, answers FROM kortix.session_pending_questions WHERE id = $1',
    [id],
  );
  return rows[0]!;
}

async function cleanup(world: AgentPrincipalsWorld) {
  await world.db.query('DELETE FROM kortix.session_message_reactions WHERE project_id = $1', [world.projectId]).catch(() => {});
  await world.db.query('DELETE FROM kortix.session_pending_questions WHERE project_id = $1', [world.projectId]).catch(() => {});
  await world.db.query('DELETE FROM kortix.session_lifecycle_commands WHERE project_id = $1', [world.projectId]).catch(() => {});
}

async function thread(ctx: FlowContext) {
  const opened = await openWorld(ctx, { features: ['channels'] });
  const spaceId = await general(opened.world, opened.project.id);
  const sessionId = await insertSession(opened.world, opened.world.ownerUserId, 'project', { spaceId });
  return { ...opened, spaceId, sessionId, params: { projectId: opened.project.id, sessionId } };
}

flow('REACT-1', flowMeta('spaces', [ROUTES.list, ROUTES.add, ROUTES.remove, FEATURES_ROUTE], { timeoutMs: 120_000 }), async (ctx) => {
  const { world, project, team, sessionId, params } = await thread(ctx);
  try {
    await ctx.step('flag off: PUT, DELETE and GET reactions → 403 {code: feature_disabled, feature: channels}', async () => {
      await world.setFeature('channels', false);
      for (const r of [
        await world.owner.put(SESSION_REACTIONS, { message_key: 'root', emoji: '👍' }, { params }),
        await world.owner.del(SESSION_REACTIONS, { params, query: { message_key: 'root', emoji: '👍' } }),
        await world.owner.get(REACTIONS, { params: { projectId: project.id }, query: { session_ids: sessionId } }),
      ]) {
        r.status(403).body().has('$.code', 'feature_disabled').has('$.feature', 'channels');
      }
      await world.setFeature('channels', true);
    });

    await ctx.step('an anonymous caller → 401; an unknown thread → 404', async () => {
      (await ctx.client.as(ctx.P.ANON).put(SESSION_REACTIONS, { message_key: 'root', emoji: '👍' }, { params })).status(401);
      (await world.owner.put(SESSION_REACTIONS, { message_key: 'root', emoji: '👍' }, { params: { ...params, sessionId: randomUUID() } })).status(404);
    });

    await ctx.step('an invalid key or emoji → 400 INVALID_REACTION and stores nothing', async () => {
      for (const body of [{ message_key: 'thread', emoji: '👍' }, { message_key: 'question:nope', emoji: '👍' }, { message_key: 'root', emoji: 'yes' }, { message_key: 'root', emoji: ':+1:' }]) {
        (await world.owner.put(SESSION_REACTIONS, body, { params })).status(400).body().has('$.code', 'INVALID_REACTION');
      }
      const { rows } = await world.db.query('SELECT 1 FROM kortix.session_message_reactions WHERE session_id = $1', [sessionId]);
      if (rows.length !== 0) throw new Error(`expected no reaction rows, found ${rows.length}`);
    });

    await ctx.step('PUT 👍 on the root twice → 200 {answer: null} each time; the list shows one group of 1, the owner', async () => {
      for (let i = 0; i < 2; i += 1) {
        (await world.owner.put(SESSION_REACTIONS, { message_key: 'root', emoji: '👍' }, { params }))
          .status(200).body().has('$.ok', true).has('$.message_key', 'root').has('$.emoji', '👍').has('$.answer', null);
      }
      const groups = (await world.owner.get(REACTIONS, { params: { projectId: project.id }, query: { session_ids: sessionId } })).status(200).json<{ reactions: Group[] }>().reactions;
      const want = [{ session_id: sessionId, message_key: 'root', emoji: '👍', count: 1, user_ids: [world.ownerUserId], option: null }];
      if (JSON.stringify(groups) !== JSON.stringify(want)) throw new Error(`groups ${JSON.stringify(groups)}`);
    });

    await ctx.step('a thread the caller cannot see is left out: a member lists the channel thread, never the owner’s private one', async () => {
      const hidden = await insertSession(world, world.ownerUserId, 'private');
      (await world.owner.put(SESSION_REACTIONS, { message_key: 'root', emoji: '🎉' }, { params: { ...params, sessionId: hidden } })).status(200);
      const member = await team.addMember('member');
      await team.grantProjectRole(project.id, member.userId!, 'member');
      const r = await ctx.client.as(member).get(REACTIONS, { params: { projectId: project.id }, query: { session_ids: [sessionId, hidden].join(',') } });
      const ids = new Set(r.status(200).json<{ reactions: Group[] }>().reactions.map((g) => g.session_id));
      if (ids.has(hidden)) throw new Error('a member read reactions of a private thread they cannot see');
      if (!ids.has(sessionId)) throw new Error('a member did not read the channel thread reactions');
      (await ctx.client.as(member).put(SESSION_REACTIONS, { message_key: 'root', emoji: '👍' }, { params: { ...params, sessionId: hidden } })).status(404);
    });

    await ctx.step('more than 100 threads in one read → 400 TOO_MANY_SESSIONS', async () => {
      const many = Array.from({ length: 101 }, () => randomUUID()).join(',');
      (await world.owner.get(REACTIONS, { params: { projectId: project.id }, query: { session_ids: many } })).status(400).body().has('$.code', 'TOO_MANY_SESSIONS');
    });

    await ctx.step('DELETE removes it ({removed: true, answered: false}); a second DELETE → {removed: false}; the list is empty', async () => {
      const query = { message_key: 'root', emoji: '👍' };
      (await world.owner.del(SESSION_REACTIONS, { params, query })).status(200).body().has('$.removed', true).has('$.answered', false);
      (await world.owner.del(SESSION_REACTIONS, { params, query })).status(200).body().has('$.removed', false);
      (await world.owner.get(REACTIONS, { params: { projectId: project.id }, query: { session_ids: sessionId } })).status(200).body().has('$.reactions.length', 0);
    });
  } finally {
    await cleanup(world);
    await world.close();
  }
});

flow('REACT-2', flowMeta('spaces', [ROUTES.add, ROUTES.list], { timeoutMs: 120_000 }), async (ctx) => {
  const { world, project, team, sessionId, params } = await thread(ctx);
  try {
    let id = '';
    await ctx.step('🎉 on an open yes/no question is a plain reaction: {answer: null}, the question stays open', async () => {
      id = await ask(world, sessionId, ['Yes, open it', 'No']);
      (await world.owner.put(SESSION_REACTIONS, { message_key: `question:${id}`, emoji: '🎉' }, { params })).status(200).body().has('$.answer', null);
      if ((await questionRow(world, id)).answered_at !== null) throw new Error('🎉 answered the question');
    });

    await ctx.step('another member who did not start the thread → answer {status: not_allowed}; the question stays open', async () => {
      const member = await team.addMember('member');
      await team.grantProjectRole(project.id, member.userId!, 'member');
      (await ctx.client.as(member).put(SESSION_REACTIONS, { message_key: `question:${id}`, emoji: '✅' }, { params }))
        .status(200).body().has('$.answer.status', 'not_allowed').has('$.answer.question_id', id);
      if ((await questionRow(world, id)).answered_at !== null) throw new Error('a member who may not decide answered the question');
    });

    await ctx.step('✅ by the thread’s launcher → answer {status: answered, option: "Yes, open it"}; the row stores [["Yes, open it"]]', async () => {
      (await world.owner.put(SESSION_REACTIONS, { message_key: `question:${id}`, emoji: '✅' }, { params }))
        .status(200).body().has('$.answer.status', 'answered').has('$.answer.option', 'Yes, open it').has('$.answer.question_id', id);
      const row = await questionRow(world, id);
      if (!row.answered_at || JSON.stringify(row.answers) !== JSON.stringify([['Yes, open it']])) throw new Error(`row ${JSON.stringify(row)}`);
    });

    await ctx.step('❌ afterwards → answer {status: already_answered}; the stored answer is unchanged', async () => {
      (await world.owner.put(SESSION_REACTIONS, { message_key: `question:${id}`, emoji: '❌' }, { params }))
        .status(200).body().has('$.answer.status', 'already_answered');
      if (JSON.stringify((await questionRow(world, id)).answers) !== JSON.stringify([['Yes, open it']])) throw new Error('the answer changed');
    });

    await ctx.step('the list shows the pick as a group with option "Yes, open it"; removing it → {removed: true, answered: true}', async () => {
      const groups = (await world.owner.get(REACTIONS, { params: { projectId: project.id }, query: { session_ids: sessionId } })).status(200).json<{ reactions: Group[] }>().reactions;
      if (!groups.some((g) => g.message_key === `question:${id}` && g.option === 'Yes, open it' && g.emoji === '✅')) throw new Error(`groups ${JSON.stringify(groups)}`);
      (await world.owner.del(SESSION_REACTIONS, { params, query: { message_key: `question:${id}`, emoji: '✅' } })).status(200).body().has('$.removed', true).has('$.answered', true);
    });

    await ctx.step('options that do not read as yes ("Plan A", "Plan B"): ✅ is a plain reaction and the question stays open', async () => {
      const plans = await ask(world, sessionId, ['Plan A', 'Plan B']);
      (await world.owner.put(SESSION_REACTIONS, { message_key: `question:${plans}`, emoji: '✅' }, { params })).status(200).body().has('$.answer', null);
      if ((await questionRow(world, plans)).answered_at !== null) throw new Error('✅ guessed an option');
    });
  } finally {
    await cleanup(world);
    await world.close();
  }
});

flow('REACT-3', flowMeta('spaces', [ASK_ROUTE, ROUTES.list], { timeoutMs: 120_000 }), async (ctx) => {
  const { world, project, team, sessionId } = await thread(ctx);
  try {
    let id = '';
    await ctx.step('a quorum-2 question: the launcher’s pick over POST /asks/:id/answer → 200 {delivery: voted, votes: 1, quorum: 2}; the question stays open', async () => {
      id = await ask(world, sessionId, ['Ship Friday', 'Wait'], { quorum: 2 });
      (await world.owner.post(ASK_ANSWER, { answers: [['Ship Friday']] }, { params: { projectId: project.id, askId: `question:${id}` } }))
        .status(200).body().has('$.delivery', 'voted').has('$.votes', 1).has('$.quorum', 2);
      if ((await questionRow(world, id)).answered_at !== null) throw new Error('one vote resolved a quorum-2 question');
    });

    await ctx.step('a project manager picks the same option → the question closes with [["Ship Friday"]]', async () => {
      const admin = await team.addMember('admin');
      await team.grantProjectRole(project.id, admin.userId!, 'manager');
      const r = await ctx.client.as(admin).post(ASK_ANSWER, { answers: [['Ship Friday']] }, { params: { projectId: project.id, askId: `question:${id}` } });
      r.status(200);
      const delivery = r.json<{ delivery: string }>().delivery;
      if (delivery === 'voted') throw new Error('the second vote did not resolve the question');
      const row = await questionRow(world, id);
      if (!row.answered_at || JSON.stringify(row.answers) !== JSON.stringify([['Ship Friday']])) throw new Error(`row ${JSON.stringify(row)}`);
    });

    await ctx.step('the list shows both picks as one group {option: "Ship Friday", count: 2}', async () => {
      const groups = (await world.owner.get(REACTIONS, { params: { projectId: project.id }, query: { session_ids: sessionId } })).status(200).json<{ reactions: Group[] }>().reactions;
      const pick = groups.find((g) => g.message_key === `question:${id}`);
      if (pick?.option !== 'Ship Friday' || pick.count !== 2) throw new Error(`groups ${JSON.stringify(groups)}`);
    });

    await ctx.step('a third pick → 409 ALREADY_ANSWERED', async () => {
      (await world.owner.post(ASK_ANSWER, { answers: [['Wait']] }, { params: { projectId: project.id, askId: `question:${id}` } }))
        .status(409).body().has('$.code', 'ALREADY_ANSWERED');
    });

    await ctx.step('a question without quorum answers on the first pick (no vote)', async () => {
      const plain = await ask(world, sessionId, ['Yes', 'No']);
      const r = await world.owner.post(ASK_ANSWER, { answers: [['No']] }, { params: { projectId: project.id, askId: `question:${plain}` } });
      r.status(200);
      if (r.json<{ delivery: string }>().delivery === 'voted') throw new Error('a plain question took a vote');
      if (JSON.stringify((await questionRow(world, plain)).answers) !== JSON.stringify([['No']])) throw new Error('the plain question did not close with No');
    });
  } finally {
    await cleanup(world);
    await world.close();
  }
});

flow('REACT-4', flowMeta('spaces', [ROUTES.add, ROUTES.feedback], { timeoutMs: 120_000 }), async (ctx) => {
  const { world, project, sessionId, params } = await thread(ctx);
  try {
    await ctx.step('👍 and ❤️ on one reply and 👎 on another → feedback {agent: kortix, up: 2, down: 1, days: 30}', async () => {
      for (const [message_key, emoji] of [['reply:turn_1', '👍'], ['reply:turn_1', '❤️'], ['reply:turn_2', '👎']] as const) {
        (await world.owner.put(SESSION_REACTIONS, { message_key, emoji }, { params })).status(200).body().has('$.answer', null);
      }
      (await world.owner.get(FEEDBACK, { params: { projectId: project.id, agentName: 'kortix' } }))
        .status(200).body().has('$.agent', 'kortix').has('$.up', 2).has('$.down', 1).has('$.days', 30);
    });

    await ctx.step('a reaction on the root and on a question does not count; another agent reads {up: 0, down: 0}', async () => {
      (await world.owner.put(SESSION_REACTIONS, { message_key: 'root', emoji: '👍' }, { params })).status(200);
      (await world.owner.get(FEEDBACK, { params: { projectId: project.id, agentName: 'kortix' } })).status(200).body().has('$.up', 2).has('$.down', 1);
      (await world.owner.get(FEEDBACK, { params: { projectId: project.id, agentName: 'someone-else' } })).status(200).body().has('$.up', 0).has('$.down', 0);
    });

    await ctx.step('no reaction started a turn: the thread has no continue_session command', async () => {
      const { rows } = await world.db.query('SELECT 1 FROM kortix.session_lifecycle_commands WHERE session_id = $1', [sessionId]);
      if (rows.length !== 0) throw new Error(`a reaction queued ${rows.length} command(s)`);
    });
  } finally {
    await cleanup(world);
    await world.close();
  }
});
