/**
 * Bot task suggestions (flag `kortix_v2_ux`): work a Bot proposes from what is
 * open in the person's connected tools (issues, pull requests, mail, calendar,
 * tickets). A suggestion is an `agent_chat_tasks` row with `state: suggested`,
 * `origin: suggestion` and no session (tasks.ts starts and dismisses it).
 *
 * - The Bot records one from its chat session or a task session of that chat,
 *   with its own token (`recordBotSuggestion`, `kortix board suggest`). A retry
 *   with the same id, and a title the chat already holds as an open task,
 *   return that task and write nothing. A chat holds at most
 *   `BOT_TASK_LIMITS.suggestions_max` suggestions.
 * - The person asks for suggestions (`requestBotSuggestions`): one hidden
 *   message goes into the chat session, and the Bot answers it with
 *   `kortix board suggest` calls and one post that lists them, since the chat
 *   is where the person sees and starts them. At most one request per
 *   chat session and minute. The message names the connected apps the Bot
 *   holds (`suggestionApps`): a Bot may not list the workspace's connectors
 *   itself. With no app, nothing is queued.
 *
 * Wire contract: @kortix/api-contract bots.ts (`BotSuggestionCreateInput`).
 */
import { BOT_TASK_LIMITS, type BotSuggestionCreateInput, type BotTask } from '@kortix/api-contract';
import { BOT_HANDOFF_CLOSE, BOT_HANDOFF_OPEN } from '@kortix/shared';
import { sessionLifecycleCommands } from '@kortix/db';
import { agentChatTasks, agentChats } from '@kortix/db/schema';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { agentAccessView, type AgentAccessView } from '../../../connectors/agent-access-view';
import { db } from '../../../shared/db';
import { buildContinueSessionCommandValues, drainSessionLifecycleQueue } from '../../session-lifecycle';
import { BOT_SESSION_SOURCE } from '../bots/keys';
import type { ProjectRow } from '../serializers';
import type { AgentChatDeps } from './chat';
import { ownSessionChat } from './messages';
import { getAgentBot, openAgentBotChat } from './service';
import { readChatTask } from './tasks';
import { AgentBotError, AgentBotPassthroughError, botForbidden, botInvalid, botTaskNotFound, type BotActor } from './types';

/** The open tasks of a chat the duplicate check reads, newest first. */
const OPEN_TASKS_READ_MAX = 500;
/** One request for suggestions per chat session in this window. */
const REQUEST_WINDOW_MS = 60_000;

const suggestionLimit = () =>
  new AgentBotError(
    409,
    'bot_suggestion_limit',
    `This chat holds ${BOT_TASK_LIMITS.suggestions_max} suggestions. The person starts or dismisses one before you add more.`,
  );

/**
 * What two titles are compared by: letters and digits only, lower case, one
 * space between words. "Review PR #12." and "review pr 12" are one task. A
 * title with no letter or digit keeps its own text. Pure.
 */
export function suggestionTitleKey(title: string): string {
  const folded = title.normalize('NFKC').toLowerCase();
  const words = folded.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return words || folded.replace(/\s+/g, ' ').trim();
}

/** A connected app the Bot can use: its name, and the slug its connector calls take. */
export interface SuggestionApp {
  slug: string;
  name: string;
}

/** How many apps a request names. */
const REQUEST_APPS_MAX = 12;
const APP_NAME_MAX = 60;

/**
 * The person's apps an agent can use: the workspace's connectors it holds with
 * an account to run as. Kortix's own connectors are not the person's apps.
 * Null when the view has no such agent. Pure.
 */
export function suggestionApps(view: Pick<AgentAccessView, 'connectors' | 'agents'>, agentName: string): SuggestionApp[] | null {
  const cells = view.agents.find((row) => row.agent === agentName)?.cells;
  if (!cells) return null;
  return view.connectors
    .filter((connector) => !connector.built_in && cells[connector.slug]?.granted === true && cells[connector.slug]?.problem !== 'no_account')
    .map((connector) => ({ slug: connector.slug, name: connector.name.replace(/[\s`"<>]+/g, ' ').trim().slice(0, APP_NAME_MAX) || connector.slug }));
}

/** The apps of the person's request, or null when they cannot be read (the request then names none). */
async function connectedApps(project: ProjectRow, actor: BotActor, agentName: string): Promise<SuggestionApp[] | null> {
  try {
    const view = await agentAccessView(project.projectId, project.accountId, actor.userId);
    return view ? suggestionApps(view, agentName) : null;
  } catch {
    return null;
  }
}

/**
 * The hidden message that asks the Bot for suggestions. The Bot answers it (it
 * is no `noReply` note). `apps`: the connected apps the Bot holds, named with
 * the slug its calls take, because a Bot may not list the workspace's
 * connectors itself; null when the server could not read them. `dismissed`:
 * titles the person turned down. The Bot cannot see that itself, and would go
 * on calling them open. Pure.
 */
export function agentSuggestionsRequestNote(apps: readonly SuggestionApp[] | null = null, dismissed: readonly string[] = []): string {
  const named = (apps ?? []).slice(0, REQUEST_APPS_MAX);
  const look = named.length
    ? [
        `Your connected apps: ${named.map((app) => `${app.name} (\`${app.slug}\`)`).join(', ')}.`,
        'In each, read what is open for this person: issues, pull requests, mail, calendar, tickets.',
        '`kortix connectors discover "<what you look for>"` finds the action, `kortix connectors show <slug>.<action>` its input, `kortix connectors call <slug> <action> \'<json>\'` runs it.',
      ]
    : ['Look at your connected connectors and at what is open there for this person: issues, pull requests, mail, calendar, tickets.'];
  const gone = dismissed.map((title) => `«${title.replace(/[<>\s]+/g, ' ').trim()}»`).join(', ');
  const body = [
    'The person asked what you can do for them now.',
    ...look,
    'Record at most 3 concrete tasks, one command for each:',
    'kortix board suggest "<verb-first title, at most 8 words>" --detail "<one line: why it matters now and where, for example: assigned to you, due Friday, in the issue tracker>"',
    'Suggest only work you can do with what is connected. Do not start the work now.',
    'The command never adds a task this chat already holds: there is nothing to list or check first.',
    ...(gone ? [`The person dismissed these: ${gone}. They no longer wait for a pick. Do not suggest or mention them again.`] : []),
    named.length ? 'If nothing is open, suggest nothing.' : 'If nothing is connected, suggest nothing and name the connector that would help.',
    'They show as a list with a Start button. End with ONE post of one plain sentence: what you looked through and, with no suggestion, why. Do not list the tasks, and ask nothing.',
  ];
  return `${BOT_HANDOFF_OPEN}\n${body.join('\n')}\n${BOT_HANDOFF_CLOSE}`;
}

/** The queue key of a request: one per chat session and minute, so a second click in that minute queues nothing. Pure. */
export function suggestionsRequestKey(chatSessionId: string, now: Date): string {
  return `agent-suggest:${chatSessionId}:${Math.floor(now.getTime() / REQUEST_WINDOW_MS)}`;
}

/** How many dismissed suggestions a request names, the last ones dismissed. */
const DISMISSED_MAX = 10;

async function dismissedTitles(chatId: string): Promise<string[]> {
  const rows = await db
    .select({ title: agentChatTasks.title })
    .from(agentChatTasks)
    .where(and(eq(agentChatTasks.chatId, chatId), eq(agentChatTasks.origin, 'suggestion'), eq(agentChatTasks.state, 'archived'), isNull(agentChatTasks.startedAt)))
    .orderBy(desc(agentChatTasks.archivedAt))
    .limit(DISMISSED_MAX);
  return rows.map((row) => row.title);
}

/** How many suggestions a chat holds. */
async function suggestionCount(executor: Pick<typeof db, 'select'>, chatId: string): Promise<number> {
  const [row] = await executor
    .select({ count: sql<number>`count(*)::int` })
    .from(agentChatTasks)
    .where(and(eq(agentChatTasks.chatId, chatId), eq(agentChatTasks.state, 'suggested')));
  return row?.count ?? 0;
}

/**
 * The Bot records a suggestion (`POST /sessions/:sessionId/chat-suggestions`): the chat session or
 * a task session of that chat, with its own token (`ownSessionChat`: `403 bot_forbidden`,
 * `404 bot_not_found`). `created`: false when the chat already held it: the same `suggestion_id`,
 * or an open task (suggested or started) with the same title. `409 bot_task_exists` when the id
 * names a task of another chat; `409 bot_suggestion_limit` at `suggestions_max`.
 */
export async function recordBotSuggestion(
  project: ProjectRow,
  actor: BotActor,
  sessionId: string,
  input: BotSuggestionCreateInput,
  now: Date = new Date(),
): Promise<{ task: BotTask; created: boolean; agentName: string }> {
  const chat = await ownSessionChat(project, actor, sessionId);
  const title = input.title.trim();
  if (!title) throw botInvalid('title is empty.');
  const brief = (input.brief ?? '').trim();
  const key = suggestionTitleKey(title);
  const written = await db.transaction(async (tx) => {
    // One writer per chat: the duplicate check and the cap read what the insert changes.
    await tx.select({ chatId: agentChats.chatId }).from(agentChats).where(eq(agentChats.chatId, chat.chatId)).for('update');
    const [same] = await tx
      .select({ taskId: agentChatTasks.taskId, chatId: agentChatTasks.chatId })
      .from(agentChatTasks)
      .where(eq(agentChatTasks.taskId, input.suggestion_id))
      .limit(1);
    if (same) {
      if (same.chatId !== chat.chatId) throw new AgentBotError(409, 'bot_task_exists', 'Another task has this id. Record the suggestion with a new id.');
      return { taskId: same.taskId, created: false };
    }
    const open = await tx
      .select({ taskId: agentChatTasks.taskId, title: agentChatTasks.title })
      .from(agentChatTasks)
      .where(and(eq(agentChatTasks.chatId, chat.chatId), inArray(agentChatTasks.state, ['suggested', 'started'])))
      .orderBy(desc(agentChatTasks.updatedAt))
      .limit(OPEN_TASKS_READ_MAX);
    const twin = open.find((row) => suggestionTitleKey(row.title) === key);
    if (twin) return { taskId: twin.taskId, created: false };
    if ((await suggestionCount(tx, chat.chatId)) >= BOT_TASK_LIMITS.suggestions_max) throw suggestionLimit();
    await tx.insert(agentChatTasks).values({
      taskId: input.suggestion_id,
      chatId: chat.chatId,
      title,
      brief,
      state: 'suggested',
      origin: 'suggestion',
      createdBySessionId: sessionId,
      createdAt: now,
      updatedAt: now,
    });
    return { taskId: input.suggestion_id, created: true };
  });
  const task = await readChatTask(project, chat.chatId, written.taskId);
  if (!task) throw botTaskNotFound();
  // A repeat names the row it matched and no more: that row may be another run's task, whose
  // brief, steps and report this session did not write.
  const shown: BotTask = written.created
    ? task
    : { ...task, brief: '', steps: [], current_step: null, summary: null, session_id: null, run_id: null, next_at: null, status: task.state === 'suggested' ? 'suggested' : 'working', started_at: null, done_at: null };
  return { task: shown, created: written.created, agentName: chat.agentName };
}

/**
 * The person asks the Bot what it can do now (`POST /bots/:botId/suggestions`). Needs `use`; a
 * session credential never asks. With no connected app the Bot holds, there is nothing to look
 * through: `requested` is false, and no chat is opened and nothing is queued. Otherwise it opens
 * (or creates) the person's chat and queues one hidden message the Bot answers, at most one per
 * chat session and minute. `apps`: the names of the apps the message names (none when they could
 * not be read). `409 bot_suggestion_limit` when the chat already holds `suggestions_max`
 * suggestions: nothing is queued.
 */
export async function requestBotSuggestions(
  project: ProjectRow,
  actor: BotActor,
  botId: string,
  deps: { chat?: AgentChatDeps; apps?: (agentName: string) => Promise<SuggestionApp[] | null> } = {},
  now: Date = new Date(),
): Promise<{ requested: boolean; apps: string[] }> {
  if (actor.sessionBound) throw botForbidden('A session credential cannot ask an agent for suggestions.');
  const bot = await getAgentBot(project, actor, botId);
  if (!bot.access.use) throw botForbidden(bot.archived_at ? 'This agent is archived.' : 'You may not use this agent.');
  const chatRowOf = async () =>
    (
      await db
        .select({ chatId: agentChats.chatId })
        .from(agentChats)
        .where(and(eq(agentChats.projectId, project.projectId), eq(agentChats.agentName, bot.bot_id), eq(agentChats.userId, actor.userId)))
        .limit(1)
    )[0];
  // A full list is refused first: it holds whatever the apps are.
  const held = await chatRowOf();
  if (held && (await suggestionCount(db, held.chatId)) >= BOT_TASK_LIMITS.suggestions_max) {
    throw new AgentBotError(409, 'bot_suggestion_limit', `This chat holds ${BOT_TASK_LIMITS.suggestions_max} suggestions. Start or dismiss one first.`);
  }
  const apps = await (deps.apps ?? ((agentName: string) => connectedApps(project, actor, agentName)))(bot.bot_id);
  // Nothing to look through: no chat is opened and no turn runs.
  if (apps && apps.length === 0) return { requested: false, apps: [] };
  const chat = await openAgentBotChat(project, actor, botId, deps.chat);
  const chatRow = held ?? (await chatRowOf());
  if (!chatRow || !chat.session_id) throw new AgentBotPassthroughError(503, { error: 'The agent chat is not ready. Try again.', code: 'bot_chat_unavailable' });
  const idempotencyKey = suggestionsRequestKey(chat.session_id, now);
  await db
    .insert(sessionLifecycleCommands)
    .values(
      buildContinueSessionCommandValues({
        source: BOT_SESSION_SOURCE,
        projectId: project.projectId,
        accountId: project.accountId,
        actorUserId: actor.userId,
        sessionId: chat.session_id,
        text: agentSuggestionsRequestNote(apps, await dismissedTitles(chatRow.chatId)),
        idempotencyKey,
      }),
    )
    .onConflictDoNothing({ target: sessionLifecycleCommands.idempotencyKey });
  drainSessionLifecycleQueue({ idempotencyKey, burst: false }).catch(() => {});
  return { requested: true, apps: (apps ?? []).slice(0, REQUEST_APPS_MAX).map((app) => app.name) };
}
