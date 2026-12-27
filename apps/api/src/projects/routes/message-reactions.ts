/**
 * Emoji reactions on channel thread messages (flag `channels`). The rules live
 * in `projects/message-reactions/service.ts`.
 *
 * GET    /v1/workspaces/:id/reactions?session_ids=a,b         the reactions on threads the caller can see
 * PUT    /v1/workspaces/:id/sessions/:sessionId/reactions     add one; on an open question it can answer it
 * DELETE /v1/workspaces/:id/sessions/:sessionId/reactions     remove one
 * GET    /v1/workspaces/:id/agents/:agentName/feedback        👍/👎 on an agent's replies, last 30 days
 *
 * Only a person reacts: an agent's own session token gets 403.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { AppEnv } from '../../types';
import { requireFeatureFlag } from '../../feature-flags/gate';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { auth, errors, json } from '../../openapi';
import { readJsonObject } from '../../shared/http-body';
import { hiddenSpaceIds } from '../../shared/space-access';
import { workspaceIdParam } from '../../shared/route-params';
import { loadProjectForUser, loadVisibleSession, loadVisibleSessionsForList, sessionIsTombstoned } from '../lib/access';
import { AnyObject, projectsApp } from '../lib/app';
import { hiddenResourcesForRequest } from '../lib/project-resources';
import { approvalCallerOf } from '../lib/http-approval-caller';
import { assertMayRunSessionAgent } from '../lib/http-session-agent-gate';
import {
  addReaction,
  AGENT_FEEDBACK_DAYS,
  agentFeedback,
  isMessageKey,
  isReactionEmoji,
  listReactions,
  removeReaction,
} from '../message-reactions/service';

const MAX_SESSIONS = 100;
const SessionParams = z.object({ workspaceId: z.string(), sessionId: z.string().min(1).max(128) });

const ReactionGroupSchema = z.object({
  session_id: z.string(),
  message_key: z.string(),
  emoji: z.string(),
  count: z.number().int(),
  user_ids: z.array(z.string()),
  option: z.string().nullable(),
});

/** The project, the `channels` flag and a person caller: the gate of every route here. */
async function loadReactionsProject(c: Context<AppEnv>) {
  if (isProjectSessionPrincipal(c)) {
    return c.json({ error: 'Only a person reacts to a message', code: 'REACTION_REQUIRES_HUMAN' }, 403);
  }
  const loaded = await loadProjectForUser(c, workspaceIdParam(c)!, 'session');
  if (!loaded) return c.json({ error: 'Not found' }, 404);
  const gate = requireFeatureFlag(c, loaded.row.metadata, 'channels');
  if (gate) return gate;
  return loaded;
}

/**
 * The project and the thread `:sessionId` a reaction writes to, when the
 * caller can see it and is in its channel. Account oversight may read a
 * private channel's thread (audited), but never write to it: a thread in a
 * channel hidden from the caller is not found, as on the ask routes.
 */
async function loadReactionThread(c: Context<AppEnv>) {
  const loaded = await loadReactionsProject(c);
  if (loaded instanceof Response) return loaded;
  const sessionId = c.req.param('sessionId')!;
  const visible = await loadVisibleSession(loaded, sessionId, c.get('sessionId') ?? null, callerKortixSessionId(c));
  if (!visible || sessionIsTombstoned(visible.row)) return c.json({ error: 'Session not found' }, 404);
  const spaceId = visible.row.spaceId;
  if (spaceId && (await hiddenSpaceIds(loaded.row.projectId, loaded.userId, callerKortixSessionId(c))).has(spaceId)) {
    return c.json({ error: 'Session not found' }, 404);
  }
  return { loaded, sessionId };
}

/** The `{ message_key, emoji }` a body or query names. Null: either is invalid. */
function reactionInput(source: Record<string, unknown>): { messageKey: string; emoji: string } | null {
  const messageKey = source.message_key;
  const emoji = source.emoji;
  return isMessageKey(messageKey) && isReactionEmoji(emoji) ? { messageKey, emoji } : null;
}

const INVALID_REACTION = {
  error: 'message_key must be root, reply:<id>, message:<id> or question:<uuid>, and emoji one emoji of at most 32 characters',
  code: 'INVALID_REACTION',
} as const;

export function registerMessageReactionRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/reactions',
      operationId: 'reactions.list',
      'x-kortix-action': 'project.session.read',
      'x-kortix-exposure': 'agent',
      tags: ['sessions'],
      summary: 'List reactions on threads',
      description:
        'The reactions on up to 100 threads (`session_ids`, comma-separated), one group per thread, message and emoji. ' +
        'Threads the caller cannot see are left out. `option` names the answer a group picked on an agent question.',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }), query: z.object({ session_ids: z.string().max(20_000) }) },
      responses: { 200: json(z.object({ reactions: z.array(ReactionGroupSchema) }), 'Reaction groups'), ...errors(400, 403, 404) },
    }),
    async (c) => {
      const loaded = await loadReactionsProject(c);
      if (loaded instanceof Response) return loaded;
      const ids = [...new Set((c.req.query('session_ids') ?? '').split(',').map((id) => id.trim()).filter(Boolean))];
      if (ids.length > MAX_SESSIONS) return c.json({ error: `At most ${MAX_SESSIONS} sessions`, code: 'TOO_MANY_SESSIONS' }, 400);
      const visible = await loadVisibleSessionsForList(loaded, ids, c.get('sessionId') ?? null, callerKortixSessionId(c), { oversight: true });
      const seen = ids.filter((id) => {
        const access = visible.get(id);
        return !!access && !sessionIsTombstoned(access.row);
      });
      return c.json({ reactions: await listReactions(loaded.row.projectId, seen) }, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/sessions/{sessionId}/reactions',
      operationId: 'reactions.add',
      'x-kortix-action': 'project.session.start',
      'x-kortix-exposure': 'human',
      tags: ['sessions'],
      summary: 'React to a thread message',
      description:
        'Body `{ message_key, emoji, confirm? }`. `message_key` is `root`, `reply:<id>`, `message:<id>` or `question:<pending question id>`. ' +
        'On an open single-choice question, ✅/👍 or ❌/👎 picks the one option whose label reads as yes or no; ' +
        '`answer` then says whether it answered the question, counted a vote toward its quorum, or was refused. ' +
        'With `confirm: true` on a `reply:` key (the agent\'s latest reply), ✅/👍 or ❌/👎 also tells the agent "yes" or "no" ' +
        'as hidden context and starts its turn, once per reply (`answer.status` `confirmed` or `already_confirmed`). ' +
        'Any other reaction is stored and never starts a turn. Adding the same reaction twice is a no-op.',
      ...auth,
      request: { params: SessionParams, body: { content: { 'application/json': { schema: AnyObject } } } },
      responses: { 200: json(AnyObject, 'Reaction added'), ...errors(400, 403, 404) },
    }),
    async (c) => {
      const thread = await loadReactionThread(c);
      if (thread instanceof Response) return thread;
      const body = await readJsonObject(c);
      const input = reactionInput(body);
      if (!input) return c.json(INVALID_REACTION, 400);
      const { loaded } = thread;
      const caller = await approvalCallerOf(c, loaded, loaded.row.projectId);
      const result = await addReaction({
        projectId: loaded.row.projectId,
        accountId: loaded.row.accountId,
        sessionId: thread.sessionId,
        messageKey: input.messageKey,
        userId: loaded.userId,
        emoji: input.emoji,
        caller,
        confirm: body.confirm === true,
        // A pick or a confirmation runs the session's agent (Strix CWE-863 on #13923).
        mayRunAgent: (target) => assertMayRunSessionAgent(c, loaded, loaded.row.projectId, target),
      });
      return c.json({ ok: true, message_key: input.messageKey, emoji: input.emoji, answer: result.answer }, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/sessions/{sessionId}/reactions',
      operationId: 'reactions.remove',
      'x-kortix-action': 'project.session.start',
      'x-kortix-exposure': 'human',
      tags: ['sessions'],
      summary: 'Remove a reaction from a thread message',
      description:
        'Query `message_key` and `emoji`. A reaction that already answered a question leaves the answer in place ' +
        '(`answered: true`): the agent has it. A vote toward a quorum is withdrawn.',
      ...auth,
      request: { params: SessionParams, query: z.object({ message_key: z.string(), emoji: z.string() }) },
      responses: { 200: json(z.object({ removed: z.boolean(), answered: z.boolean() }), 'Reaction removed'), ...errors(400, 403, 404) },
    }),
    async (c) => {
      const thread = await loadReactionThread(c);
      if (thread instanceof Response) return thread;
      const input = reactionInput({ message_key: c.req.query('message_key'), emoji: c.req.query('emoji') });
      if (!input) return c.json(INVALID_REACTION, 400);
      const { loaded } = thread;
      const result = await removeReaction({
        projectId: loaded.row.projectId,
        accountId: loaded.row.accountId,
        sessionId: thread.sessionId,
        messageKey: input.messageKey,
        userId: loaded.userId,
        emoji: input.emoji,
      });
      return c.json(result, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/agents/{agentName}/feedback',
      operationId: 'agents.feedback.get',
      'x-kortix-action': 'project.agent.read',
      'x-kortix-exposure': 'agent',
      tags: ['projects'],
      summary: "Count reactions on an agent's replies",
      description:
        'Positive (👍 ❤️ 🎉 🙌 🔥 💯) and negative (👎) reactions people left on the agent’s replies in channel threads, ' +
        'last 30 days. Question answers and votes do not count.',
      ...auth,
      request: { params: z.object({ workspaceId: z.string(), agentName: z.string().min(1).max(128) }) },
      responses: { 200: json(z.object({ agent: z.string(), up: z.number().int(), down: z.number().int(), days: z.number().int() }), 'Feedback counts'), ...errors(403, 404) },
    }),
    async (c) => {
      const loaded = await loadReactionsProject(c);
      if (loaded instanceof Response) return loaded;
      const agentName = c.req.param('agentName')!;
      // An agent outside the caller's agent scope answers as an agent with no reactions, which is the answer for an unknown name too.
      const hidden = await hiddenResourcesForRequest({ actor: loaded.actor, projectId: loaded.row.projectId, row: loaded.row });
      if (hidden?.agent(agentName)) return c.json({ agent: agentName, up: 0, down: 0, days: AGENT_FEEDBACK_DAYS }, 200);
      return c.json({ agent: agentName, ...(await agentFeedback(loaded.row.projectId, agentName)) }, 200);
    },
  );
}
