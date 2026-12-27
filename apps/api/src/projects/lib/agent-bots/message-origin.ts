/**
 * What an agent's chat message came from (`BotMessage.origin`): the task whose
 * report it relays, the person's request for suggestions, a reminder, a
 * trigger, a channel or a change request. Read, never stored: the turn that
 * wrote the message names the `continue_session` row that started it, so a
 * message from before this existed has its origin too.
 *
 * Null when the message answers the person's own message, which the chat shows
 * above it, and whenever the origin is not certain. Never a guess.
 */
import type { BotMessageOrigin } from '@kortix/api-contract';
import { sessionLifecycleCommands, sessionTurns } from '@kortix/db';
import { agentChatMessages, agentChatRuns, agentChatTasks } from '@kortix/db/schema';
import { and, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';
import { UUID_IN_TEXT_PATTERN } from '../../../shared/validate';
import { loggedError } from './types';

/** An agent message, as far as its origin needs it. */
export interface OriginPost {
  sessionId: string | null;
  text: string;
  createdAt: Date;
}
export interface OriginTurn {
  sessionId: string;
  messageId: string | null;
  startedAt: Date;
}
/** A `continue_session` row: what may have started a turn. */
export interface OriginCommand {
  sessionId: string | null;
  source: string;
  key: string | null;
  /** The keys of every notice the row carries (`session-notice-batch.ts`). */
  noticeKeys: readonly string[];
  /** Every wire message id the row was sent under (`wire-id-match.ts`). */
  wireIds: readonly string[];
  /** A note the agent does not answer: it starts no turn. */
  silent: boolean;
  triggerSlug: string | null;
  /** The number in a change request's notice. */
  changeRequest: string | null;
  createdAt: Date;
}
export interface OriginTask {
  taskId: string | null;
  title: string;
}
export interface OriginFacts {
  turns: readonly OriginTurn[];
  commands: readonly OriginCommand[];
  /** The work the chat started, by its session. */
  tasks: ReadonlyMap<string, OriginTask>;
  /** When the person wrote in the chat. */
  people: readonly Date[];
}

const SESSION_LINK_RE = new RegExp(`/sessions/(${UUID_IN_TEXT_PATTERN})(?![0-9a-f-])`, 'gi');
const UUID_RE = new RegExp(UUID_IN_TEXT_PATTERN, 'i');
const CHANNELS: ReadonlySet<string> = new Set(['slack', 'email', 'telegram', 'teams', 'discord', 'phone', 'imessage']);

const newest = <T>(rows: readonly T[], at: (row: T) => Date): T | undefined =>
  rows.reduce<T | undefined>((best, row) => (best === undefined || at(row) > at(best) ? row : best), undefined);

function taskOrigin(facts: OriginFacts, sessionId: string): BotMessageOrigin | null {
  const task = facts.tasks.get(sessionId);
  return task ? { kind: 'task', id: task.taskId, label: task.title || null } : null;
}

/** The row that started `turn`: the one its message id names, else the newest row before it that carries no id at all. */
function commandOf(turn: OriginTurn, commands: readonly OriginCommand[]): OriginCommand | undefined {
  const own = commands.filter((row) => row.sessionId === turn.sessionId && !row.silent);
  const named = turn.messageId ? own.filter((row) => row.wireIds.includes(turn.messageId!)) : [];
  return newest(named, (row) => row.createdAt) ?? newest(own.filter((row) => row.wireIds.length === 0 && row.createdAt <= turn.startedAt), (row) => row.createdAt);
}

/** Pure. */
export function originOf(post: OriginPost, facts: OriginFacts): BotMessageOrigin | null {
  if (!post.sessionId) return null;
  const own = taskOrigin(facts, post.sessionId);
  if (own) return own;
  // The report ends with its task's link (`agentChatNote`): certain also when it joined a running turn.
  for (const [, id] of post.text.matchAll(SESSION_LINK_RE)) {
    const linked = taskOrigin(facts, id!.toLowerCase());
    if (linked) return linked;
  }
  const turn = newest(facts.turns.filter((row) => row.sessionId === post.sessionId && row.startedAt <= post.createdAt), (row) => row.startedAt);
  const command = turn && commandOf(turn, facts.commands);
  if (!command) return null;
  // The person wrote since: the post may answer them, whatever started the turn.
  if (facts.people.some((wroteAt) => wroteAt > command.createdAt && wroteAt <= post.createdAt)) return null;
  const { source, key } = command;
  if (source === 'system:subagent-finished') {
    const ids = new Set((command.noticeKeys.length > 0 ? command.noticeKeys : [key ?? '']).flatMap((item) => UUID_RE.exec(item)?.[0].toLowerCase() ?? []));
    return ids.size === 1 ? taskOrigin(facts, [...ids][0]!) : null;
  }
  if (key?.startsWith('agent-suggest:')) return { kind: 'suggestions', id: null, label: null };
  if (source === 'trigger:reminder') return { kind: 'reminder', id: null, label: null };
  if (source.startsWith('trigger:')) return { kind: 'trigger', id: command.triggerSlug, label: command.triggerSlug };
  if (CHANNELS.has(source)) return { kind: 'channel', id: source, label: null };
  if ((source === 'system:cr-merged' || source === 'system:cr-expired') && command.noticeKeys.length <= 1) {
    return { kind: 'change_request', id: (key && UUID_RE.exec(key)?.[0].toLowerCase()) || null, label: command.changeRequest };
  }
  return null;
}

/** How long before its turn a row may have been queued. */
const QUEUED_MAX_MS = 24 * 60 * 60_000;
const ROWS_MAX = 1_000;

/**
 * The origins of `posts` (the agent messages of one page), in order. One
 * indexed read each of the sessions' turns and rows, and of the chat's work.
 * A failed read answers null for all: the chat itself still loads.
 */
export async function readMessageOrigins(chatId: string, posts: readonly OriginPost[]): Promise<Array<BotMessageOrigin | null>> {
  const sessionIds = [...new Set(posts.flatMap((post) => post.sessionId ?? []))];
  if (sessionIds.length === 0) return posts.map(() => null);
  try {
    const times = posts.map((post) => post.createdAt.getTime());
    const from = new Date(Math.min(...times) - QUEUED_MAX_MS);
    const until = new Date(Math.max(...times));
    const { payload, result } = sessionLifecycleCommands;
    const [turns, commands, runs, people] = await Promise.all([
      db
        .select({ sessionId: sessionTurns.sessionId, messageId: sessionTurns.messageId, startedAt: sessionTurns.startedAt })
        .from(sessionTurns)
        .where(and(inArray(sessionTurns.sessionId, sessionIds), gte(sessionTurns.startedAt, from), lte(sessionTurns.startedAt, until)))
        .orderBy(desc(sessionTurns.startedAt))
        .limit(ROWS_MAX),
      db
        .select({
          sessionId: sessionLifecycleCommands.sessionId,
          source: sessionLifecycleCommands.source,
          key: sessionLifecycleCommands.idempotencyKey,
          createdAt: sessionLifecycleCommands.createdAt,
          noticeKeys: sql<unknown>`${payload}->'noticeKeys'`,
          wireId: sql<string | null>`${payload}->>'wireMessageId'`,
          redeliveredId: sql<string | null>`${payload}->>'redeliveredMessageId'`,
          redeliveredIds: sql<unknown>`${payload}->'redeliveredMessageIds'`,
          forwardedId: sql<string | null>`${result}->>'forwarded_message_id'`,
          silent: sql<boolean>`coalesce(${payload}->>'noReply', 'false') = 'true'`,
          triggerSlug: sql<string | null>`${payload}->>'triggerSlug'`,
          changeRequest: sql<string | null>`case when ${sessionLifecycleCommands.source} like 'system:cr-%' then substring(${payload}->>'text' from 'CR #([0-9]+)') end`,
        })
        .from(sessionLifecycleCommands)
        .where(
          and(
            inArray(sessionLifecycleCommands.sessionId, sessionIds),
            eq(sessionLifecycleCommands.commandType, 'continue_session'),
            gte(sessionLifecycleCommands.createdAt, from),
            lte(sessionLifecycleCommands.createdAt, until),
          ),
        )
        .orderBy(desc(sessionLifecycleCommands.createdAt))
        .limit(ROWS_MAX),
      db
        .select({ sessionId: agentChatRuns.sessionId, runTitle: agentChatRuns.title, taskId: agentChatTasks.taskId, title: agentChatTasks.title })
        .from(agentChatRuns)
        .leftJoin(agentChatTasks, eq(agentChatTasks.sessionId, agentChatRuns.sessionId))
        .where(and(eq(agentChatRuns.chatId, chatId), eq(agentChatRuns.trigger, 'child')))
        .orderBy(desc(agentChatRuns.createdAt))
        .limit(ROWS_MAX),
      db
        .select({ createdAt: agentChatMessages.createdAt })
        .from(agentChatMessages)
        .where(and(eq(agentChatMessages.chatId, chatId), eq(agentChatMessages.author, 'person'), gte(agentChatMessages.createdAt, from), lte(agentChatMessages.createdAt, until)))
        .orderBy(desc(agentChatMessages.seq))
        .limit(ROWS_MAX),
    ]);
    const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
    const facts: OriginFacts = {
      turns,
      commands: commands.map(({ wireId, redeliveredId, redeliveredIds, forwardedId, noticeKeys, ...row }) => ({
        ...row,
        noticeKeys: strings(noticeKeys),
        wireIds: [wireId, redeliveredId, forwardedId, ...strings(redeliveredIds)].filter((id): id is string => !!id),
      })),
      people: people.map((row) => row.createdAt),
      tasks: new Map(runs.map((run) => [run.sessionId.toLowerCase(), { taskId: run.taskId, title: run.title ?? run.runTitle }])),
    };
    return posts.map((post) => originOf(post, facts));
  } catch (error) {
    logger.warn('[agent-bots] message origins not read', { chat_id: chatId, error: loggedError(error) });
    return posts.map(() => null);
  }
}
