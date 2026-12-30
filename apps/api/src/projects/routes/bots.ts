/**
 * Bots: `/v1/workspaces/:workspaceId/bots/*`, legacy `/v1/projects/:workspaceId/bots/*` (project flag `kortix_v2_ux`).
 *
 * v1, Bots = Agents: a Bot is a primary agent of kortix.yaml (`primary: true`),
 * My Kortix first. `bot_id` is the agent slug. The routes build a `BotActor`
 * from the credential and hand plain values to
 * `projects/lib/agent-bots/service.ts`, which owns every rule. A session-bound
 * credential carries its session (`sessionId`): only that kind writes a task
 * plan, and never configures a Bot.
 *
 * Bot tasks (`/bot-tasks`, `/bots/:botId/tasks`): projects/lib/agent-bots/tasks.ts.
 * The Agent page's tabs (`/bots/:botId/tabs`): `getAgentBotTabs` and
 * `setAgentBotTabs` in projects/lib/agent-bots/service.ts. The agent's own
 * session may replace them, so the routes ask only `project.read` (`read` tier).
 * The caller's own sections and pins of the Agents list (`/bot-layout`):
 * projects/lib/agent-bots/layout.ts. A person's own credential only.
 * Suggestions (`/bots/:botId/suggestions`, `/sessions/:sessionId/chat-suggestions`): a Bot
 * proposes tasks and the person starts or dismisses them: projects/lib/agent-bots/suggestions.ts.
 *
 * The DM of a chat (`BOT_MESSAGE_ROUTES`): the person reads it with
 * `GET /bots/:botId/messages`; the chat session and its runs post to it and
 * read it with their own token (`/sessions/:sessionId/chat-messages`):
 * projects/lib/agent-bots/messages.ts.
 *
 * Wire contract: @kortix/api-contract bots.ts. Errors: `404 bot_not_found`,
 * `403 bot_forbidden`, `400 bot_invalid`, `409 bot_exists`, body
 * `{ error, code }`. A store refusal (a read-only config, a conflict, a failed
 * session create) passes through with its own status and body. The v0 routes
 * with no v1 meaning (archive, inbox, channels, members, iMessage) answer
 * `410 bot_route_retired`. Flag off: `403 feature_disabled` on every route.
 */
import { createRoute, z } from '@hono/zod-openapi';
import {
  BOT_LIMITS,
  BOT_TASK_LIMITS,
  BotChatSchema,
  BotMessagesQuerySchema,
  BotMessagesResponseSchema,
  BotCreateInputSchema,
  BotDeleteResponseSchema,
  BotLayoutResponseSchema,
  BotLayoutSchema,
  BotListResponseSchema,
  BotRunListResponseSchema,
  BotRunPlanBodySchema,
  BotRunSchema,
  BotSchema,
  BotSuggestionCreateInputSchema,
  BotSuggestionCreateResponseSchema,
  BotSuggestionsRequestResponseSchema,
  BotTabsInputSchema,
  BotTabsResponseSchema,
  BotTaskCreateInputSchema,
  BotTaskDetailSchema,
  BotTaskListResponseSchema,
  BotTaskSchema,
  BotTaskUpdateInputSchema,
  BotTaskViewSchema,
  BotUpdateInputSchema,
  PostChatMessageBodySchema,
  PostChatMessageResponseSchema,
  PostPersonMessageBodySchema,
  type BotMessagesQuery,
} from '@kortix/api-contract';
import { canonicalAgentName } from '@kortix/shared';
import type { Context } from 'hono';
import { appVisibleToViewer } from '../../apps/route-access';
import { PROJECT_ACTIONS } from '../../iam';
import { captureActorEvent } from '../../analytics/actor-event';
import { requireFeatureFlag } from '../../feature-flags/gate';
import { mayWriteConfigPath } from '../../iam/path-access';
import { analyticsSource } from '../../middleware/analytics-source';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { auth, errors, json, lenientBody, queryText } from '../../openapi';
import { workspaceIdParam } from '../../shared/route-params';
import type { AppEnv } from '../../types';
import { loadProjectForUser, projectCapabilityAllowed } from '../lib/access';
import { artifactReaderOf } from '../lib/artifact-access';
import { projectsApp } from '../lib/app';
import type { ProjectRow } from '../lib/serializers';
import { namedGoalReaderOf } from '../goals/http-access';
import * as bots from '../lib/agent-bots/service';
import type { TabAccess } from '../lib/agent-bots/tab-targets';
import * as botLayout from '../lib/agent-bots/layout';
import * as botTasks from '../lib/agent-bots/tasks';
import * as botMessages from '../lib/agent-bots/messages';
import * as botSuggestions from '../lib/agent-bots/suggestions';
import * as botReminders from '../lib/agent-bots/reminders';
import { serializeSessionReminder } from '../lib/session-reminders';
import { triggerSchedulingState } from '../lib/http-trigger-scheduling';
import { readJsonObject } from '../../shared/http-body';
import { botKindOf } from '../lib/agent-bots/task-events';
import { visibleAskSessionIds } from '../lib/ask-visibility';
import { needsYouCallerOf } from '../lib/http-needs-you-caller';
import { needsYouByBot } from '../lib/needs-you/service';
import { personUserId } from './session-watch';
import { AgentBotError, AgentBotPassthroughError, type BotActor } from '../lib/agent-bots/types';

type BotContextC = Context<AppEnv>;

const projectParams = z.object({ workspaceId: z.string() });
const CHAT_OPEN_QUERY_DOCS = z.object({
  threads: queryText('`1`: the threaded chat (no session is created). Absent: the chat\'s one session, for clients from before threads.'),
});
const botParams = projectParams.extend({ botId: z.string() });
const BOT_ERRORS = errors(400, 403, 404);

interface Scope {
  project: ProjectRow;
  actor: BotActor;
  /** The person's own credential (`personUserId`): only a person's create counts as `prompt_sent`. */
  person: boolean;
  /** The credential holds `project.session.read`: it may see chat text, plans and reports. Memoized. */
  readsContent: () => Promise<boolean>;
}

/**
 * `session`: project.session.start. `content`: also project.session.read, for a
 * route that returns what a chat or a task said. `read`: project.read.
 */
type BotTier = 'session' | 'read' | 'content';

/** The project, the flag, and who calls. A Response when the request ends here. */
/**
 * `tier`: the project access the route asks. `read` only for a route a session
 * calls on its own chat (the DM, a task's plan): every agent holds
 * workspace.read, so a Bot whose `kortix_permissions` is none still posts and
 * reads its own DM and writes its task's plan.
 */
async function scopeOf(c: BotContextC, tier: BotTier = 'session'): Promise<Scope | Response> {
  const projectId = workspaceIdParam(c) ?? '';
  const loaded = await loadProjectForUser(c, projectId, tier === 'content' ? 'session' : tier);
  if (!loaded) return c.json({ error: 'Not found', code: 'bot_not_found' }, 404);
  const gate = requireFeatureFlag(c, loaded.row.metadata, 'kortix_v2_ux');
  if (gate) return gate;
  // A chat's messages and a task's report are session content: the same leaf as the session log.
  if (tier === 'content' && !(await projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, loaded.row.projectId, 'project.session.read'))) {
    return c.json({ error: 'This credential may not read session content.', code: 'bot_forbidden' }, 403);
  }
  const bound = callerKortixSessionId(c);
  const sessionId = isProjectSessionPrincipal(c) && bound ? bound : null;
  const mayWriteAgents = await mayWriteConfigPath('agents', (action) => projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, loaded.row.projectId, action));
  let byBot: Promise<Readonly<Record<string, number>>> | null = null;
  // Read once, and only by the reads that show counts: the same items the Needs you feed lists.
  const needsYouByBotOf = () => (byBot ??= needsYouCallerOf(c, loaded).then((caller) => needsYouByBot(loaded.row, { ...caller, actor: loaded.actor })));
  const visibility = { callerSessionId: (c.get('sessionId') as string | undefined) ?? null, boundCredentialSessionId: bound };
  const visibleSessions = (ids: readonly string[]) => visibleAskSessionIds(loaded, ids, visibility);
  const mayStopSessions = () => projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, loaded.row.projectId, 'project.session.stop');
  let reads: Promise<boolean> | null = tier === 'content' ? Promise.resolve(true) : null;
  const readsContent = () => (reads ??= projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, loaded.row.projectId, 'project.session.read'));
  return {
    project: loaded.row,
    actor: { userId: loaded.userId, iam: loaded.actor, mayWriteAgents, sessionId, sessionBound: bound !== null, needsYouByBot: needsYouByBotOf, visibleSessions, mayStopSessions },
    person: personUserId(c, loaded) !== null,
    readsContent,
  };
}

async function parseBody<T>(c: BotContextC, schema: z.ZodType<T>): Promise<T | Response> {
  const raw = await c.req.json().catch(() => null);
  const parsed = schema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.slice(0, 20).map((i) => `${i.path.join('.') || 'body'}: ${i.message}`);
  return c.json({ error: `The request body is invalid. ${issues.join('; ')}`, code: 'bot_invalid' }, 400);
}

function failure(c: BotContextC, error: unknown): Response {
  if (error instanceof AgentBotError) return c.json({ error: error.message, code: error.code }, error.status);
  if (error instanceof AgentBotPassthroughError) return c.json(error.body, error.status as 503);
  throw error;
}

/**
 * Mount a handler: scope, then `fn`, with an `AgentBotError` answered as its
 * body. The route's typed-response check cannot follow a shared helper's
 * Response, so it is skipped here (as in routes/goals.ts).
 */
function handler(fn: (c: BotContextC, scope: Scope) => Promise<Response>, tier: BotTier = 'session'): never {
  return (async (c: BotContextC) => {
    const scope = await scopeOf(c, tier);
    if (scope instanceof Response) return scope;
    try {
      return await fn(c, scope);
    } catch (error) {
      return failure(c, error);
    }
  }) as never;
}

/** What the caller may name as a tab: the Apps, artifacts and sessions it sees, the goals its person reads (agent-bots/tab-targets.ts). */
const tabAccessOf = (c: BotContextC, scope: Scope): TabAccess => ({
  artifacts: () => artifactReaderOf(c, scope.project.projectId),
  apps: async () => {
    const { userId, iam } = scope.actor;
    if (!(await projectCapabilityAllowed(c, userId, scope.project.accountId, scope.project.projectId, PROJECT_ACTIONS.PROJECT_APP_READ))) return null;
    return (app) => appVisibleToViewer(app, { userId, actor: iam }, 'open');
  },
  goals: () => namedGoalReaderOf(c, { userId: scope.actor.userId, row: scope.project }),
  sessions: async () => ((await scope.readsContent()) ? (scope.actor.visibleSessions ?? null) : null),
});

const param = (c: BotContextC, name: string) => c.req.param(name) ?? '';

const CONTENT_FORBIDDEN = { error: 'This credential may not read session content.', code: 'bot_forbidden' } as const;

/** A Bot without its chat preview: the read for a credential that may not read session content. */
const withoutPreview = <T extends { last_message?: unknown }>(bot: T): T => ({ ...bot, last_message: null });

/** A run lists its plan steps: session content. A session's own token reads only its own chat's runs. */
const runsReadable = async (scope: Scope) => scope.actor.sessionBound || (await scope.readsContent());

/** The v0 routes with no v1 meaning: `410 bot_route_retired` with the flag on, `403 feature_disabled` with it off. */
const RETIRED_ROUTES: ReadonlyArray<{ method: 'get' | 'post' | 'put' | 'delete'; path: string; operationId: string; summary: string }> = [
  { method: 'post', path: '/{workspaceId}/bots/{botId}/archive', operationId: 'bots.archive', summary: 'Archive a Bot (retired)' },
  { method: 'post', path: '/{workspaceId}/bots/{botId}/unarchive', operationId: 'bots.unarchive', summary: 'Unarchive a Bot (retired)' },
  { method: 'get', path: '/{workspaceId}/bots/{botId}/inbox', operationId: 'bots.inbox.list', summary: "List a Bot's inbox (retired)" },
  { method: 'post', path: '/{workspaceId}/bots/{botId}/inbox', operationId: 'bots.inbox.create', summary: 'Raise an inbox item (retired)' },
  { method: 'post', path: '/{workspaceId}/bots/{botId}/inbox/{itemId}/resolve', operationId: 'bots.inbox.resolve', summary: 'Answer an inbox item (retired)' },
  { method: 'get', path: '/{workspaceId}/bots/{botId}/channels', operationId: 'bots.channels.list', summary: "List a Bot's channels (retired)" },
  { method: 'put', path: '/{workspaceId}/bots/{botId}/channels/{spaceId}', operationId: 'bots.channels.set', summary: 'Add a Bot to a channel (retired)' },
  { method: 'delete', path: '/{workspaceId}/bots/{botId}/channels/{spaceId}', operationId: 'bots.channels.remove', summary: 'Remove a Bot from a channel (retired)' },
  { method: 'get', path: '/{workspaceId}/bots/{botId}/members', operationId: 'bots.members.list', summary: 'List the members of a Bot (retired)' },
  { method: 'put', path: '/{workspaceId}/bots/{botId}/members/{principalType}/{principalId}', operationId: 'bots.members.set', summary: 'Share a Bot (retired)' },
  { method: 'delete', path: '/{workspaceId}/bots/{botId}/members/{principalType}/{principalId}', operationId: 'bots.members.remove', summary: 'Stop sharing a Bot (retired)' },
  { method: 'post', path: '/{workspaceId}/bots/{botId}/imessage/pairing', operationId: 'bots.imessage.pairing.create', summary: 'Issue an iMessage pairing code (retired)' },
  { method: 'get', path: '/{workspaceId}/bots/{botId}/imessage/handles', operationId: 'bots.imessage.handles.list', summary: 'List paired iMessage numbers (retired)' },
  { method: 'delete', path: '/{workspaceId}/bots/{botId}/imessage/handles/{handle}', operationId: 'bots.imessage.handles.remove', summary: 'Unpair an iMessage number (retired)' },
];

/** The path parameters a retired route's path names, all strings. */
function retiredParams(path: string) {
  const names = [...path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!);
  return z.object(Object.fromEntries(names.map((name) => [name, z.string()])));
}

function registerRetiredBotRoutes(): void {
  for (const route of RETIRED_ROUTES) {
    projectsApp.openapi(
      createRoute({
        method: route.method,
        path: route.path,
        operationId: route.operationId,
        'x-kortix-action': 'project.read',
        'x-kortix-exposure': 'human',
        tags: ['bots'],
        deprecated: true,
        summary: route.summary,
        description: 'Retired with Bots v1 (Bots are agents). Answers `410 bot_route_retired`. Flag `kortix_v2_ux`; off: `403 feature_disabled`.',
        ...auth,
        request: { params: retiredParams(route.path) },
        responses: { ...errors(403, 404, 410) },
      }),
      handler(async (c) => c.json({ error: 'This Bot route is retired: a Bot is an agent now.', code: 'bot_route_retired' }, 410)),
    );
  }
}

function registerBotReadRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bots',
      operationId: 'bots.list',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: 'List the Bots the caller can use',
      description:
        'The primary agents of the workspace the caller may use or configure, My Kortix first, then in kortix.yaml order. `?archived=1` adds the disabled ' +
        'agents the caller may configure. Flag `kortix_v2_ux`.',
      ...auth,
      request: { params: projectParams, query: z.object({ archived: z.string().optional() }) },
      responses: { 200: json(BotListResponseSchema, 'The Bots'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const archived = ['1', 'true'].includes(c.req.query('archived') ?? '');
      const list = await bots.listAgentBots(scope.project, scope.actor, { archived });
      return c.json({ bots: (await scope.readsContent()) ? list : list.map(withoutPreview) }, 200);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bots/{botId}',
      operationId: 'bots.get',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: 'Read one Bot',
      description: "The Bot (`botId` = the agent slug) with the caller's rights (`access`), status and chat facts. Flag `kortix_v2_ux`.",
      ...auth,
      request: { params: botParams },
      responses: { 200: json(BotSchema, 'The Bot'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const bot = await bots.getAgentBot(scope.project, scope.actor, param(c, 'botId'));
      return c.json((await scope.readsContent()) ? bot : withoutPreview(bot), 200);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bots/{botId}/runs',
      operationId: 'bots.runs.list',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "List the working sessions of the caller's chat with a Bot",
      description: "The child runs of the caller's chat with the Bot, newest first, at most 200. Flag `kortix_v2_ux`.",
      ...auth,
      request: { params: botParams },
      responses: { 200: json(BotRunListResponseSchema, 'The runs'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      if (!(await runsReadable(scope))) return c.json(CONTENT_FORBIDDEN, 403);
      return c.json({ runs: await bots.listAgentBotRuns(scope.project, scope.actor, param(c, 'botId')) }, 200);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bot-runs',
      operationId: 'bots.runs.all',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "List the working sessions of all the caller's Bot chats",
      description: "The child runs of every chat of the caller in the workspace, started in the last 30 days, newest first, at most 200. Flag `kortix_v2_ux`.",
      ...auth,
      request: { params: projectParams },
      responses: { 200: json(BotRunListResponseSchema, 'The runs'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      if (!(await runsReadable(scope))) return c.json(CONTENT_FORBIDDEN, 403);
      return c.json({ runs: await bots.listAllAgentBotRuns(scope.project, scope.actor) }, 200);
    }),
  );
}

function registerBotWriteRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/bots',
      operationId: 'bots.create',
      // Any member creates a Personal Bot; a Team Bot needs project.agent.write (the service checks).
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['bots'],
      summary: 'Create a Bot',
      description:
        'A new primary agent in kortix.yaml, its slug from the name. `visibility: private` (default, Personal): any member; the agent is granted to the ' +
        'caller only. `workspace` (Team): needs `project.agent.write`; the agent is granted to the whole workspace. `409 bot_exists` when another write ' +
        'took the slug first. Flag `kortix_v2_ux`.',
      ...auth,
      request: { params: projectParams, body: { content: { 'application/json': { schema: lenientBody(BotCreateInputSchema.shape) } } } },
      responses: { 201: json(BotSchema, 'The Bot'), ...BOT_ERRORS, ...errors(409) },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BotCreateInputSchema);
      if (body instanceof Response) return body;
      return c.json(await bots.createAgentBot(scope.project, scope.actor, body), 201);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'patch',
      path: '/{workspaceId}/bots/{botId}',
      operationId: 'bots.update',
      // The Personal Bot's owner configures it without project.agent.write (the service checks).
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['bots'],
      summary: 'Change a Bot',
      description:
        'Needs `configure` (the Personal Bot owner, or `project.agent.write`). `name`, `description`, `instructions`, `model` and `color` change the ' +
        "agent's kortix.yaml block; `visibility` changes its grants (`workspace` needs `project.agent.write`); `drive_enabled` and `capabilities` " +
        'change its profile. My Kortix takes `review_policy` and `capabilities`. Flag `kortix_v2_ux`.',
      ...auth,
      request: { params: botParams, body: { content: { 'application/json': { schema: lenientBody(BotUpdateInputSchema.shape) } } } },
      responses: { 200: json(BotSchema, 'The Bot'), ...BOT_ERRORS, ...errors(409) },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BotUpdateInputSchema);
      if (body instanceof Response) return body;
      if (body.review_policy !== undefined) {
        const off = requireFeatureFlag(c, scope.project.metadata, 'review_outcome');
        if (off) return off;
      }
      return c.json(await bots.updateAgentBot(scope.project, scope.actor, param(c, 'botId'), body), 200);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/bots/{botId}',
      operationId: 'bots.delete',
      // The Personal Bot's owner deletes it without project.agent.write (the service checks).
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['bots'],
      summary: 'Delete a Bot',
      description:
        "Needs `configure` (the Personal Bot owner, or `project.agent.write`). Removes the agent and the triggers that start it from kortix.yaml in one " +
        "save (`removed_triggers`: needs `project.trigger.delete` when it has any, `403 bot_triggers_need_delete`) and pauses its reminders. Its chats, " +
        "sessions and files stay. Deletes sent at the same time are saved together, so none refuses another. Deleting the default agent makes My Kortix " +
        "the default; `409 bot_is_default` when My Kortix is off. Flag `kortix_v2_ux`.",
      ...auth,
      request: { params: botParams },
      responses: { 200: json(BotDeleteResponseSchema, 'What was deleted'), ...BOT_ERRORS, ...errors(409) },
    }),
    handler(async (c, scope) => c.json(await bots.deleteAgentBot(scope.project, scope.actor, param(c, 'botId')), 200)),
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/bots/{botId}/chat',
      operationId: 'bots.chat.open',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "Open the caller's chat with an agent",
      description:
        "Needs `use`. The caller's one-to-one chat with the agent, created on the first call. With `threads=1` (a client that sends " +
        '`POST /bots/{botId}/messages`): opening it starts no session, a message does. `chat_id` and `workers` (the sessions working on the ' +
        "chat's threads, every running one first) are set, and `waiting_thread_root_ids` (the threads whose session has not started yet); `session_id`, `generation` and `previous_session_ids` are kept for older clients. " +
        "Without it (older clients): the chat's one session, created or replaced as needed, and its create's error passes through. Flag `kortix_v2_ux`.",
      ...auth,
      request: { params: botParams, query: CHAT_OPEN_QUERY_DOCS },
      responses: { 200: json(BotChatSchema, 'The chat'), ...BOT_ERRORS, ...errors(503) },
    }),
    handler(async (c, scope) => {
      const botId = param(c, 'botId');
      // A client from before threads prompts the returned `session_id` itself: it keeps its session.
      if (c.req.query('threads') === '1') return c.json(await bots.openThreadedAgentBotChat(scope.project, scope.actor, botId), 200);
      return c.json(await bots.openAgentBotChat(scope.project, scope.actor, botId), 200);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/bots/{botId}/read',
      operationId: 'bots.chat.read',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['bots'],
      summary: "Mark the caller's chat with a Bot read or unread",
      description:
        "Sets the chat's read time to now: `unread` turns false until the Bot writes again. With `{ \"unread\": true }` it clears the read time instead. Flag `kortix_v2_ux`.",
      ...auth,
      request: { params: botParams, body: { content: { 'application/json': { schema: z.object({ unread: z.boolean().optional() }) } }, required: false } },
      responses: { 204: { description: 'Marked' }, ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const body = (await c.req.json().catch(() => null)) as { unread?: unknown } | null;
      await bots.markAgentBotRead(scope.project, scope.actor, param(c, 'botId'), body?.unread === true);
      return c.body(null, 204);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/sessions/{sessionId}/plan',
      operationId: 'bots.runs.plan.set',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "Set a Bot task's plan",
      description:
        "The task's session sends its whole plan, replacing the last one: at most 12 steps, each a title and `pending`, `in_progress` or `completed`. " +
        "Only the task's own session token: `403` for any other caller, `404` when the session is no task of a Bot. Flag `kortix_v2_ux`.",
      ...auth,
      request: {
        params: projectParams.extend({ sessionId: z.string().min(1).max(128) }),
        body: { content: { 'application/json': { schema: BotRunPlanBodySchema } }, required: true },
      },
      responses: { 200: json(BotRunSchema, 'The task with its plan'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BotRunPlanBodySchema);
      if (body instanceof Response) return body;
      return c.json(await bots.setAgentBotRunPlan(scope.project, scope.actor, param(c, 'sessionId'), body.steps), 200);
    }, 'read'),
  );
}

const taskParams = projectParams.extend({ taskId: z.string() });
/** The Bot slug a `?bot=` filter names; a longer value is no slug. */
const BOT_SLUG_MAX = 64;

/**
 * Bot tasks (`BOT_TASK_ROUTES`): the caller's tasks, derived status on every read. Errors:
 * `404 bot_task_not_found` (no such task, or another person's), `409 bot_task_exists`,
 * `409 bot_suggestion_limit`, `400 bot_invalid`, `404 bot_not_found`, `403 bot_forbidden`.
 */
/**
 * The Agent page's tabs after Chat, the same for every member who opens the
 * Agent. Tier `read`: the agent's own session sets them (`kortix agents tabs`)
 * even when its `kortix_permissions` grant no session start. The service
 * decides who may write (`botTabsAccess`).
 */
function registerBotTabRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bots/{botId}/tabs',
      operationId: 'bots.tabs.get',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "Read the tabs of an agent's page",
      description:
        "The tabs after Chat on the agent's page, in order, and `can_edit`: the caller may replace them. A person reads them when they may use or " +
        "configure the agent; a session token reads its own agent's tabs, or another agent's it may see. Flag `kortix_v2_ux`.",
      ...auth,
      request: { params: botParams },
      responses: { 200: json(BotTabsResponseSchema, 'The tabs'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => c.json(await bots.getAgentBotTabs(scope.project, scope.actor, param(c, 'botId')), 200), 'read'),
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/bots/{botId}/tabs',
      operationId: 'bots.tabs.set',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "Replace the tabs of an agent's page",
      description:
        "The whole ordered list after Chat (Chat is always first and is never stored): add, remove, rename and reorder in one call. Every member " +
        'who opens the agent sees the same tabs. At most 20 tabs, titles 1–60 characters, ids 1–64 of `A-Za-z0-9_-`, each id and each target once. ' +
        "`ref`: an artifact, App or goal by its id, link or name (an artifact also by its path in Files, an App by its slug), stored as its id, or `drive`, `review`, `skills`, `triggers`, `connectors`, `artifacts`, `apps` or `goals` (`page`). " +
        "A person needs `configure` (the agent's owner, or `project.agent.write`). A session token may for its own agent only. Anyone else who " +
        'sees the agent gets `403 bot_forbidden`. Flag `kortix_v2_ux`.',
      ...auth,
      request: { params: botParams, body: { content: { 'application/json': { schema: lenientBody(BotTabsInputSchema.shape) } } } },
      responses: { 200: json(BotTabsResponseSchema, 'The tabs as stored'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BotTabsInputSchema);
      if (body instanceof Response) return body;
      return c.json(await bots.setAgentBotTabs(scope.project, scope.actor, param(c, 'botId'), body.tabs, tabAccessOf(c, scope)), 200);
    }, 'read'),
  );
}

/** The caller's own arrangement of the Agents list. */
function registerBotLayoutRoutes(): void {
  const description =
    "The caller's sections in order (`{ id, name, agents }`, `agents` are `bot_id`s; the nameless section `top` lists above every heading) and pins. " +
    "Private: nobody reads another person's. A person's own credential only: `403 bot_forbidden` for any other. Flag `kortix_v2_ux`.";
  const personOf = (scope: Scope): string => {
    if (!scope.person) throw new AgentBotError(403, 'bot_forbidden', 'Only a person has an arrangement of the Agents list.');
    return scope.actor.userId;
  };
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bot-layout',
      operationId: 'bots.layout.get',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['bots'],
      summary: "Read the caller's sections and pins of the Agents list",
      description: `${description} \`layout\` is null when the caller saved none.`,
      ...auth,
      request: { params: projectParams },
      responses: { 200: json(BotLayoutResponseSchema, 'The arrangement'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => c.json(await botLayout.getAgentListLayout(scope.project.projectId, personOf(scope)), 200), 'read'),
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/bot-layout',
      operationId: 'bots.layout.set',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['bots'],
      summary: "Replace the caller's sections and pins of the Agents list",
      description: `${description} The whole arrangement; the last write wins. At most 100 sections, 500 agents in each, names up to 100 characters, 48,000 characters of JSON.`,
      ...auth,
      request: { params: projectParams, body: { content: { 'application/json': { schema: lenientBody(BotLayoutSchema.shape) } } } },
      responses: { 200: json(BotLayoutResponseSchema, 'The arrangement as stored'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const userId = personOf(scope);
      const body = await parseBody(c, BotLayoutSchema);
      if (body instanceof Response) return body;
      return c.json(await botLayout.setAgentListLayout(scope.project.projectId, userId, body), 200);
    }, 'read'),
  );
}

function registerBotTaskRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bot-tasks',
      operationId: 'bots.tasks.list',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "List the caller's Bot tasks",
      description:
        "The caller's tasks with every Bot they may use, newest update first, at most 200, each with its derived `status`. `view=open` (default): " +
        'every started task not done or archived. `view=scheduled`: the open tasks with an active reminder, and the active reminders the Bot chat sessions ' +
        'hold themselves (`kind: reminder`). `view=done`: tasks marked done in the last 30 days. `view=suggested`: the tasks a Bot suggested that the ' +
        'caller has not started or dismissed. `counts` covers the 200 open tasks updated last, and `counts.suggested` the suggestions. A Bot chat ' +
        'session reads its own chat only. Flag `kortix_v2_ux`.',
      ...auth,
      request: {
        params: projectParams,
        query: z.object({
          bot: queryText('Only the tasks of this Bot (an agent slug).'),
          view: queryText('open (default), scheduled, done or suggested.'),
          limit: queryText(`At most this many tasks, 1-${BOT_TASK_LIMITS.list_max}. Default ${BOT_TASK_LIMITS.list_max}.`),
        }),
      },
      responses: { 200: json(BotTaskListResponseSchema, 'The tasks'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const view = BotTaskViewSchema.safeParse(c.req.query('view') || 'open');
      const rawLimit = c.req.query('limit');
      const limit = rawLimit === undefined || rawLimit === '' ? BOT_TASK_LIMITS.list_max : Number(rawLimit);
      const rawBot = c.req.query('bot')?.trim() || null;
      if (!view.success) return c.json({ error: 'view is open, scheduled, done or suggested.', code: 'bot_invalid' }, 400);
      if (!Number.isInteger(limit) || limit < 1 || limit > BOT_TASK_LIMITS.list_max) {
        return c.json({ error: `limit is a whole number from 1 to ${BOT_TASK_LIMITS.list_max}.`, code: 'bot_invalid' }, 400);
      }
      if (rawBot && rawBot.length > BOT_SLUG_MAX) return c.json({ error: 'bot is not an agent slug.', code: 'bot_invalid' }, 400);
      const bot = rawBot ? canonicalAgentName(rawBot) : null;
      return c.json(await botTasks.listBotTasks(scope.project, scope.actor, { bot, view: view.data, limit }), 200);
    }, 'content'),
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bot-tasks/{taskId}',
      operationId: 'bots.tasks.get',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: 'Read one of the caller\'s Bot tasks',
      description:
        "The task with its full report, outputs, its session's active reminders and the ids of its open asks. Opening a task never starts its " +
        "session's box. `404 bot_task_not_found` for another person's task. Flag `kortix_v2_ux`.",
      ...auth,
      request: { params: taskParams },
      responses: { 200: json(BotTaskDetailSchema, 'The task'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => c.json(await botTasks.getBotTask(scope.project, scope.actor, param(c, 'taskId')), 200), 'content'),
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/bots/{botId}/tasks',
      operationId: 'bots.tasks.create',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['bots'],
      summary: 'Add a task for a Bot',
      description:
        "Needs `use`; a person only. The task starts at once in its own session, a background child of the caller's chat with the Bot " +
        '(created when needed). `task_id` is generated by the client: repeating it returns the same task. `409 bot_task_exists` when the id names ' +
        'a task of another chat. Flag `kortix_v2_ux`.',
      ...auth,
      request: { params: botParams, body: { content: { 'application/json': { schema: lenientBody(BotTaskCreateInputSchema.shape) } } } },
      responses: { 201: json(BotTaskSchema, 'The task'), ...BOT_ERRORS, ...errors(409, 503) },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BotTaskCreateInputSchema);
      if (body instanceof Response) return body;
      // A person's own credential only: a service account or a session token would be recorded as the person.
      if (!scope.person) return c.json({ error: 'Only a person adds a task for an agent.', code: 'bot_forbidden' }, 403);
      return c.json(await botTasks.createAgentChatTask(scope.project, scope.actor, param(c, 'botId'), body, {}, { source: analyticsSource(c) }), 201);
    }, 'content'),
  );

  projectsApp.openapi(
    createRoute({
      method: 'patch',
      path: '/{workspaceId}/bot-tasks/{taskId}',
      operationId: 'bots.tasks.update',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['bots'],
      summary: 'Rename, close or re-open a Bot task, or start or dismiss a suggestion',
      description:
        'The task owner only (a person). `title` renames it. `state: done` (Mark as done) and `archived` close it and switch off the active ' +
        'reminders of its session; `started` re-opens it without a new turn. On a suggestion (`state: suggested`): `started` starts it in its own ' +
        "session, a background child of the caller's chat with the Bot (a refusal leaves it a suggestion); `archived` dismisses it; `done` " +
        'is `400 bot_invalid`. `state: suggested` undoes a dismissal: only a ' +
        'dismissed suggestion that was never started returns to the suggestions (`400 bot_invalid` for any other task, ' +
        '`409 bot_suggestion_limit` when the chat is full). ' +
        "`404 bot_task_not_found` for another person's task. Flag `kortix_v2_ux`.",
      ...auth,
      request: { params: taskParams, body: { content: { 'application/json': { schema: lenientBody(BotTaskUpdateInputSchema.shape) } } } },
      responses: { 200: json(BotTaskSchema, 'The task'), ...BOT_ERRORS, ...errors(409, 503) },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BotTaskUpdateInputSchema);
      if (body instanceof Response) return body;
      // Starting a suggestion creates a session that acts as the person: their own credential only (`person`).
      return c.json(await botTasks.updateBotTask(scope.project, scope.actor, param(c, 'taskId'), body, { person: scope.person }), 200);
    }, 'content'),
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/bots/{botId}/suggestions',
      operationId: 'bots.suggestions.request',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['bots'],
      summary: 'Ask a Bot what it can do now',
      description:
        "Needs `use`; a person only. Queues one hidden message into the caller's chat with the Bot (created when needed). The message names " +
        'the connected apps the Bot holds (`apps`); the Bot reads what is open there and records up to 3 suggestions, which ' +
        '`GET /bot-tasks?view=suggested` then lists. With no connected app, nothing is queued: `200` and `requested: false`. At most one ' +
        'request per chat session and minute: a repeat in that minute queues nothing and answers the same. `409 bot_suggestion_limit` when the ' +
        `chat already holds ${BOT_TASK_LIMITS.suggestions_max} suggestions. Flag \`kortix_v2_ux\`.`,
      ...auth,
      request: { params: botParams },
      responses: {
        200: json(BotSuggestionsRequestResponseSchema, 'No connected app: nothing is queued'),
        202: json(BotSuggestionsRequestResponseSchema, 'The request is queued'),
        ...BOT_ERRORS,
        ...errors(409, 503),
      },
    }),
    handler(async (c, scope) => {
      // A person's own credential only: the message is sent to the Bot as the person.
      if (!scope.person) return c.json({ error: 'Only a person asks an agent for suggestions.', code: 'bot_forbidden' }, 403);
      const answer = await botSuggestions.requestBotSuggestions(scope.project, scope.actor, param(c, 'botId'));
      return c.json(answer, answer.requested ? 202 : 200);
    }, 'content'),
  );
}

const sessionParams = projectParams.extend({ sessionId: z.string().min(1).max(128) });

/** The DM page query, or the `400 bot_invalid` answer. */
function messagesQuery(c: BotContextC): BotMessagesQuery | Response {
  const parsed = BotMessagesQuerySchema.safeParse(c.req.query());
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'query'}: ${i.message}`);
  return c.json({ error: `The query is invalid. ${issues.join('; ')}`, code: 'bot_invalid' }, 400);
}

const MESSAGES_QUERY_DOCS = z.object({
  before: queryText('Only messages with a lower `seq` (exclusive): the page before the one you hold.'),
  limit: queryText(`At most this many messages, 1-${BOT_LIMITS.messages_page_max}. Default 50.`),
  q: queryText('Only messages whose text contains this, case-insensitive. At most 200 characters.'),
  thread_root_id: queryText('Only one thread: its root message and every reply in it.'),
});

/**
 * The DM of a Bot chat (`BOT_MESSAGE_ROUTES`, projects/lib/agent-bots/messages.ts). The person reads
 * their own chat; the chat session and its runs post and read with their own token.
 */
function registerBotMessageRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bots/{botId}/messages',
      operationId: 'bots.messages.list',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: 'Read your chat with an agent',
      description:
        "The caller's own chat with the agent: the person's prompts and the agent's posts, one page, oldest first. `before` pages back by `seq`; `q` " +
        'filters by text. A person only: a session token reads its chat through `GET /sessions/{sessionId}/chat-messages` (`403 bot_forbidden`). ' +
        '`404 bot_not_found` when the caller may not use the agent or has no chat with it. Flag `kortix_v2_ux`.',
      ...auth,
      request: { params: botParams, query: MESSAGES_QUERY_DOCS },
      responses: { 200: json(BotMessagesResponseSchema, 'One page of the chat'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const query = messagesQuery(c);
      if (query instanceof Response) return query;
      return c.json(await bots.listAgentBotMessages(scope.project, scope.actor, param(c, 'botId'), query), 200);
    }, 'content'),
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/bots/{botId}/messages',
      operationId: 'bots.messages.create',
      'x-kortix-action': 'project.read',
      // A person only: a session token is refused (`403 bot_forbidden`).
      'x-kortix-exposure': 'human',
      tags: ['bots'],
      summary: 'Send a message to an agent',
      description:
        "The caller's message to their own chat with the agent. It is stored first, then routed: a new message (no `thread_root_id`) starts a thread " +
        'and a session that works on it; a reply in a thread goes to that thread\'s session. With `continue_thread: true` and no `thread_root_id`, ' +
        "the message joins the chat's last thread while that thread can take it (its last message is no notice and at most 15 min old, and its session " +
        'is not at work), else it starts a thread. Where a thread router is set up, a message that follows up on one of the recent threads joins that thread, ' +
        'and new work starts a thread; the returned `thread_root_id` names the thread. The agent answers in the chat. `message_id` (generated ' +
        'by the caller) makes a retry return the same message (`200`) and start nothing new; the same id with other content is `409 message_id_conflict`. ' +
        'A new thread waits its turn when 5 already run; `429 bot_thread_limit` when 25 work or wait. `503 bot_chat_unavailable` when the message was not stored. ' +
        'A person only: a session token is `403 bot_forbidden`. Flag `kortix_v2_ux`.',
      ...auth,
      request: {
        params: botParams,
        body: { content: { 'application/json': { schema: lenientBody(PostPersonMessageBodySchema.shape) } }, required: true },
      },
      responses: {
        201: json(PostChatMessageResponseSchema, 'The message, stored and queued'),
        200: json(PostChatMessageResponseSchema, 'The message of an earlier try with the same id'),
        ...BOT_ERRORS,
        ...errors(409, 429, 503),
      },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, PostPersonMessageBodySchema);
      if (body instanceof Response) return body;
      const posted = await bots.postAgentBotPersonMessage(scope.project, scope.actor, param(c, 'botId'), body);
      return c.json({ message: posted.message }, posted.created ? 201 : 200);
    }, 'content'),
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/chat-messages',
      operationId: 'sessions.chatMessages.create',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "Post to an agent's chat",
      description:
        "`kortix board post`: the chat session, or a task session of that chat, posts a message to the person's chat with the agent, with files named by path " +
        'and Kortix artifacts named by id or URL (`artifacts`; each must be an artifact of this workspace the session may read, else `400 bot_invalid`, ' +
        'one answer for an unknown, foreign or unreadable one). The message also carries, once per chat, the artifacts the session created and the ' +
        "workspace's artifacts its text links; each comes back as `{ artifact_id, url }`. " +
        'A generative UI block in `text` (a fenced `openui` block) that does not render as written is refused with `400 bot_invalid` and the reason. ' +
        "`message_id` (generated by the caller) makes a retry return the same message. Only the session's own token: `403 bot_forbidden` for " +
        'any other caller, `404 bot_not_found` when the session is not an agent chat or one of its tasks. Flag `kortix_v2_ux`.',
      ...auth,
      request: {
        params: sessionParams,
        body: { content: { 'application/json': { schema: lenientBody(PostChatMessageBodySchema.shape) } }, required: true },
      },
      responses: { 201: json(PostChatMessageResponseSchema, 'The message'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, PostChatMessageBodySchema);
      if (body instanceof Response) return body;
      // `--artifact`: each one is read with the posting session's own artifact access.
      const artifactViewer = body.artifacts?.length ? await artifactReaderOf(c, scope.project.projectId) : null;
      const posted = await botMessages.postAgentMessage(scope.project, scope.actor, param(c, 'sessionId'), body, { artifactViewer });
      // Counts only. A session token is an agent: the actor path counts it for the person who started the session.
      if (posted.created) {
        captureActorEvent(c, {
          workspaceId: scope.project.projectId,
          accountId: scope.project.accountId,
          userId: scope.actor.userId,
          event: 'bot_message_posted',
          dedupeKey: posted.message.message_id,
          properties: { author: 'agent', via: 'cli', bot_kind: botKindOf(posted.agentName) },
        });
      }
      return c.json({ message: posted.message }, 201);
    }, 'read'),
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/chat-suggestions',
      operationId: 'sessions.chatSuggestions.create',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: 'Suggest a task to the person',
      description:
        '`kortix board suggest`: the chat session, or a task session of that chat, records a task the agent can do for the person. The person ' +
        'sees it in their tasks and starts or dismisses it; nothing runs until they start it. `suggestion_id` (generated by the caller) makes a ' +
        'retry return the same suggestion. A title the chat already holds as a suggested or started task returns that task (`200`, ' +
        `\`created: false\`). \`409 bot_suggestion_limit\` when the chat holds ${BOT_TASK_LIMITS.suggestions_max} suggestions. Only the session's own ` +
        'token: `403 bot_forbidden` for any other caller, `404 bot_not_found` when the session is not an agent chat or one of its tasks. Flag `kortix_v2_ux`.',
      ...auth,
      request: {
        params: sessionParams,
        body: { content: { 'application/json': { schema: lenientBody(BotSuggestionCreateInputSchema.shape) } }, required: true },
      },
      responses: {
        201: json(BotSuggestionCreateResponseSchema, 'The new suggestion'),
        200: json(BotSuggestionCreateResponseSchema, 'The task the chat already held'),
        ...BOT_ERRORS,
        ...errors(409),
      },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BotSuggestionCreateInputSchema);
      if (body instanceof Response) return body;
      const recorded = await botSuggestions.recordBotSuggestion(scope.project, scope.actor, param(c, 'sessionId'), body);
      return c.json({ task: recorded.task, created: recorded.created }, recorded.created ? 201 : 200);
    }, 'read'),
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/sessions/{sessionId}/chat-messages',
      operationId: 'sessions.chatMessages.list',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "Read an agent's chat from one of its sessions",
      description:
        '`kortix board history`: the whole chat the session belongs to, across every session of the chat, one page, oldest first. ' +
        "`before` pages back by `seq`; `q` filters by text, case-insensitive; `thread_root_id` keeps one thread (`--thread`). Only the session's own token: `403 bot_forbidden` for any " +
        'other caller, `404 bot_not_found` when the session is not an agent chat or one of its tasks. Flag `kortix_v2_ux`.',
      ...auth,
      request: { params: sessionParams, query: MESSAGES_QUERY_DOCS },
      responses: { 200: json(BotMessagesResponseSchema, 'One page of the chat'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const query = messagesQuery(c);
      if (query instanceof Response) return query;
      return c.json(await botMessages.listSessionChatMessages(scope.project, scope.actor, param(c, 'sessionId'), query), 200);
    }, 'read'),
  );
}

const reminderParams = sessionParams.extend({ reminderId: z.string().min(1).max(128) });
/** A reminder as the session reminder routes serialize it, with `scheduling`. */
const BotReminderSchema = z.record(z.string(), z.any());
const BOT_REMINDER_ERRORS = errors(400, 403, 404, 409);
const BOT_REMINDER_ACCESS =
  "Only the session's own token: `403 bot_forbidden` for any other caller, `404 bot_not_found` when the session is not an agent chat or one of its tasks. " +
  'Flags `kortix_v2_ux` and `reminders`.';

/** A reminder row as a response: with whether it fires on its own now (`scheduling`), so a paused workspace is told at once. */
async function botReminderBody(c: BotContextC, scope: Scope, row: Parameters<typeof serializeSessionReminder>[0]) {
  return { ...serializeSessionReminder(row), scheduling: await triggerSchedulingState(c, { userId: scope.actor.userId, row: scope.project }, row, 'session') };
}

/**
 * A Bot's own reminders (lib/agent-bots/reminders.ts): the chat session, or a
 * task session of that chat, sets, lists and cancels reminders on its own
 * session. `project.read`, as the chat post: the session is checked in the
 * service, so a Bot whose `kortix_permissions` list leaves out
 * `workspace.session.start` still reminds its own chat.
 */
function registerBotReminderRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/chat-reminders',
      operationId: 'sessions.chatReminders.create',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "Set a reminder on an agent's own chat",
      description:
        '`kortix board remind`: the chat session, or a task session of that chat, sets a reminder on its own session. At the time it fires, that session runs again with `prompt`. ' +
        'Give `in` or `at` for one fire, `every` or `cron` to repeat. The answer carries `scheduling`: `paused` means it does not fire until a person resumes triggers. ' +
        '`409 bot_reminder_limit` at the cap. ' +
        BOT_REMINDER_ACCESS,
      ...auth,
      request: {
        params: sessionParams,
        body: {
          required: true,
          content: {
            'application/json': {
              schema: lenientBody({
                prompt: z.string().openapi({ description: 'What the session does when the reminder fires.' }),
                in: z.string().optional().openapi({ description: 'Fire once after this long: 30s, 10m, 2h, 1d.' }),
                at: z.string().optional().openapi({ description: 'Fire once at this ISO-8601 instant.' }),
                every: z.string().optional().openapi({ description: 'Repeat on this period. A minimum applies.' }),
                cron: z.string().optional().openapi({ description: 'Repeat on a cron expression.' }),
                timezone: z.string().optional().openapi({ description: 'IANA timezone of `cron`. Default UTC.' }),
              }),
            },
          },
        },
      },
      responses: { 201: json(BotReminderSchema, 'The reminder'), ...BOT_REMINDER_ERRORS },
    }),
    handler(async (c, scope) => {
      const off = requireFeatureFlag(c, scope.project.metadata, 'reminders');
      if (off) return off;
      const body = await readJsonObject(c);
      const row = await botReminders.createAgentChatReminder(scope.project, scope.actor, param(c, 'sessionId'), body);
      return c.json(await botReminderBody(c, scope, row), 201);
    }, 'read'),
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/sessions/{sessionId}/chat-reminders',
      operationId: 'sessions.chatReminders.list',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "List the reminders on an agent's own chat",
      description: '`kortix board reminders`: the reminders on the calling session, oldest first. ' + BOT_REMINDER_ACCESS,
      ...auth,
      request: { params: sessionParams },
      responses: { 200: json(z.object({ reminders: z.array(BotReminderSchema) }), 'The reminders'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const off = requireFeatureFlag(c, scope.project.metadata, 'reminders');
      if (off) return off;
      const rows = await botReminders.listAgentChatReminders(scope.project, scope.actor, param(c, 'sessionId'));
      return c.json({ reminders: rows.map(serializeSessionReminder) }, 200);
    }, 'read'),
  );

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/sessions/{sessionId}/chat-reminders/{reminderId}',
      operationId: 'sessions.chatReminders.delete',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "Cancel a reminder on an agent's own chat",
      description: '`kortix board remind cancel`: removes one reminder of the calling session. `404 bot_reminder_not_found` for any other id. ' + BOT_REMINDER_ACCESS,
      ...auth,
      request: { params: reminderParams },
      responses: { 200: json(z.object({ ok: z.boolean() }), 'Cancelled'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const off = requireFeatureFlag(c, scope.project.metadata, 'reminders');
      if (off) return off;
      await botReminders.deleteAgentChatReminder(scope.project, scope.actor, param(c, 'sessionId'), param(c, 'reminderId'));
      return c.json({ ok: true }, 200);
    }, 'read'),
  );
}

export function registerBotRoutes(): void {
  registerBotReadRoutes();
  registerBotWriteRoutes();
  registerBotTabRoutes();
  registerBotLayoutRoutes();
  registerBotTaskRoutes();
  registerBotMessageRoutes();
  registerBotReminderRoutes();
  registerRetiredBotRoutes();
}
