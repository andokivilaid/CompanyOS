/**
 * The decoupled agent chat (flag `kortix_v2_ux`): a person's 1:1 with an agent
 * is a stored conversation, and sessions are the hidden workers of its
 * threads, the way the Slack connector works. The spec is
 * `.agents/skills/kortix-bot/references/decoupled-chat.md`.
 *
 *   a person posts          → the message is stored and one job is queued, in one transaction
 *   a top-level message     → a new thread: its own worker session, created by the job
 *   a plain message         → with `continue_thread`: the chat's last thread while it is unanswered; then the thread the
 *                             router picks (thread-router.ts), else the last thread when it can take it (threadToContinue):
 *                             a pause between two messages never costs the session that has the context
 *   a reply in a thread     → the thread's worker: steers its running turn, or starts the next one
 *   the worker is gone      → a new worker for that thread, which reads the thread first
 *   the worker answers      → `kortix board post`: its own message, never a copy of its session's text (messages.ts)
 *   its turn fails or stops → a notice in its thread
 *
 * Jobs of one thread run one at a time, in send order (`order` = chat and
 * thread root): a reply never overtakes the message that started its worker.
 * Two threads run at once: one long task never blocks a new question.
 *
 * A worker's first prompt quotes every message of its thread stored so far,
 * and records the highest `seq` it quoted (`AGENT_CHAT_QUOTED_SEQ_KEY`, in
 * the create's session metadata). A message at or below that `seq` is never
 * delivered to that worker again.
 *
 * Persisted keys (never change them: the queue and the lifecycle keep them):
 *   queue            `agent-chat.messages`
 *   job              `agent-chat-msg:<message_id>`, then `…:wait-<n>` while the worker waits for capacity
 *   job order        `agent-chat:<chat_id>:<thread_root_id>`
 *   worker create    `agent-chat:create:<chat_id>:<thread_root_id>:<n>`, n = earlier workers of the thread;
 *                    `…:<n>:retry-<k>` after that create failed for good k times
 *   delivery         `agent-chat:msg:<message_id>`
 */
import type { BotMessage, PostPersonMessageBody } from '@kortix/api-contract';
import { BOT_LIMITS } from '@kortix/api-contract';
import { jobQueue, projectSessions, sessionLifecycleCommands, sessionSandboxes, sessionTurns } from '@kortix/db';
import { agentChatMessages, agentChatRuns, agentChats } from '@kortix/db/schema';
import { genuiToMarkdown } from '@kortix/sdk/genui';
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, like, lt, or, sql } from 'drizzle-orm';
import { resolveFeatureFlag } from '../../../feature-flags/registry';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';
import { enqueueJob, JobDeferred, registerJobHandler, runQueueNow, type Job } from '../../../shared/job-queue';
import { captureProductEvent } from '../../../shared/product-analytics';
import { projectsView } from '../../../workspaces/rows';
import { createSession, drainSessionLifecycleQueue, enqueueContinueSessionCommand } from '../../session-lifecycle';
import type { PromptPartWire } from '../../session-lifecycle/prompt-payload';
import { BOT_SESSION_SOURCE } from '../bots/keys';
import type { ProjectRow } from '../serializers';
import { onDevTunnel, staleDevTunnel } from '../../../platform/dev-tunnel-stamp';
import { sessionContinues, upsertAgentChat } from './chat';
import { finishAgentChatRun, reopenAgentChatRun, type ReadyAgentChatTask } from './runs';
import { attachPersonFiles, ownFolderFiles, promptFileName, promptWithFiles } from './message-files';
import { fileKindOf, postedFilePath, postStoppedNotice, postThreadNotice, serializeChatMessage } from './messages';
import { routeThread, threadRouterConfigured, type RouterDecision } from './thread-router';
import { botKindOf } from './task-events';
import { AGENT_CHAT_SESSION_LABEL, AGENT_CHAT_TOPIC_KEY, agentChatTopic } from './session-label';
import {
  AGENT_CHAT_BUSY_THREADS_MAX,
  AGENT_CHAT_QUEUE,
  AGENT_CHAT_RUNNING_THREADS_MAX,
  busyThreadCount,
  THREAD_PLACE_RETRY_MS,
  threadHasPlace,
  threadOrderKey,
  wakeWaitingThreads,
} from './thread-queue';
import { AgentBotError, botInvalid, loggedError } from './types';

type MessageRow = typeof agentChatMessages.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Tx | typeof db;

/** The session metadata key of a worker: the highest `seq` of its thread its first prompt quoted. */
export const AGENT_CHAT_QUOTED_SEQ_KEY = 'agent_chat_quoted_seq';
/** The session metadata key of a worker: the agent's display name, for the notices of its thread. */
export const AGENT_CHAT_AGENT_NAME_KEY = 'agent_chat_agent_name';
/** The label of every session an agent chat thread starts: the session lists filter by it. */
export { AGENT_CHAT_SESSION_LABEL } from './session-label';
/** Messages before a new thread's root that its worker's first prompt quotes. */
const CONTEXT_MESSAGES = 12;
/** The newest threads whose last agent reply a new thread's worker reads. */
const CONTEXT_THREADS = 3;
/** Agent replies read to find the newest threads' last replies. */
const CONTEXT_REPLY_SCAN = 50;
/** Thread messages a worker's first prompt quotes at most. */
const CONTEXT_THREAD_MESSAGES = 50;
/** The longest one quoted message, and all of them together. */
const CONTEXT_MESSAGE_CHARS = 1_500;
const CONTEXT_TOTAL_CHARS = 8_000;
/** An interactive chat gives up sooner than the queue's default (8): about 5 min of retries. */
const JOB_MAX_ATTEMPTS = 6;
/** A worker create takes the sandbox's start; a follow-up only queues. */
const JOB_VISIBILITY_MS = 3 * 60_000;
/** A message whose thread's worker still waits for capacity: queued again this often, at most this many times (about 35 min in all). */
const WAIT_DELAY_MS = 60_000;
const WAIT_MAX = 6;
/** Creates of one worker that failed for good before the thread gets a notice instead. */
const CREATE_RETRIES_MAX = 5;
/**
 * After a whole round of creates failed for good, the thread waits this long
 * and then tries again under a new round of keys. Without it a thread whose
 * creates failed during an outage never started a worker again: every later
 * message joined it and got no reply (2026-12-17, a local tunnel outage).
 */
const CREATE_ROUND_COOLDOWN_MS = 2 * 60_000;
/** Rounds of creates one worker generation gets: a thread that can never start stops asking. */
const CREATE_ROUNDS_MAX = 20;
/** A plain message joins the chat's last thread, answered or not, while that thread's newest message is at most this old. */
export const CONTINUE_THREAD_IDLE_MS = 15 * 60_000;
/**
 * Past {@link CONTINUE_THREAD_IDLE_MS} and up to this age the last thread is
 * `quiet`: when no router read the message, it still takes it. The clock
 * cannot tell a new subject from the same one, and a second session for the
 * same subject loses the context the first one has.
 */
export const CONTINUE_THREAD_QUIET_MS = 24 * 60 * 60_000;
/**
 * A worker with an open turn takes no plain message once the person's last
 * message in its thread is older than this: it is at work. A worker whose box
 * still boots has no open turn, so this clock does not apply to it.
 */
export const CONTINUE_THREAD_BUSY_MS = 30_000;
/**
 * A message that joined a thread by itself (`continue_thread`) and finds the
 * thread's worker still created looks again this often while it is younger
 * than the window: it reaches the worker seconds after the worker exists.
 */
const WORKER_START_POLL_MS = 3_000;
const WORKER_START_POLL_WINDOW_MS = 2 * 60_000;

export { AGENT_CHAT_BUSY_THREADS_MAX, AGENT_CHAT_QUEUE, AGENT_CHAT_RUNNING_THREADS_MAX };

const warn = (what: string, fields: Record<string, unknown>) => (error: unknown) => {
  logger.warn(`[agent-chat] ${what}`, { ...fields, error: loggedError(error) });
};

/** The agent a message is posted to, as the service resolved it. */
export interface ThreadAgent {
  slug: string;
  name: string;
}

/** A thread's root: the message itself for a top-level message. Pure. */
export function threadRootOf(row: Pick<MessageRow, 'messageId' | 'threadRootId'>): string {
  return row.threadRootId ?? row.messageId;
}

/**
 * The thread has a worker or one is starting: a `thread` run, or a queued
 * routing job. False: a post to it starts its first worker. Read in the
 * caller's transaction.
 */
async function threadStarted(tx: Tx, chatId: string, threadRootId: string): Promise<boolean> {
  const rows = await tx.execute<{ started: boolean }>(sql`
    select (
      exists (select 1 from ${agentChatRuns} r
        where r.chat_id = ${chatId}::uuid and r.trigger = 'thread' and r.thread_root_id::text = ${threadRootId})
      or exists (select 1 from ${jobQueue} j
        where j.queue = ${AGENT_CHAT_QUEUE} and j.status = 'queued' and j.order_key = ${threadOrderKey(chatId, threadRootId)})
    ) as started`);
  return Boolean([...rows][0]?.started);
}

/**
 * The thread a plain message joins (`continue_thread`, no `thread_root_id`):
 * the thread of the chat's newest message before `seq`, so quick messages and
 * small talk share one worker. Null (a new thread) when the chat has no
 * message yet, when that thread's newest message is a notice (a failed start
 * or a stopped turn) or older than {@link CONTINUE_THREAD_IDLE_MS} (see
 * `quiet`), or when
 * its worker runs and is at work: it posted after the person's last message
 * there, or it has an open turn and that message is older than
 * {@link CONTINUE_THREAD_BUSY_MS}. A worker whose box still boots has no open
 * turn: it takes the message, however long the boot. In doubt a new thread:
 * one long task never holds a new question. Read in the caller's transaction
 * after the seq bump, at the database's clock, once.
 *
 * `unanswered`: that thread takes the message and the agent has not posted in
 * it since the person's last message there: a burst, or a worker that still
 * starts. Such a message joins it whatever the router says.
 *
 * `quiet`: that thread is older than {@link CONTINUE_THREAD_IDLE_MS} (so `root`
 * is null) and at most {@link CONTINUE_THREAD_QUIET_MS} old, the person wrote
 * in it, the agent answered and its worker does not run. It is the fallback
 * for a message no router read ({@link plainMessageThread}).
 */
async function threadToContinue(tx: Executor, chatId: string, seq: number): Promise<{ root: string | null; unanswered: boolean; quiet: string | null }> {
  // The chat's newest message is also the newest message of its thread. `turn_open`: the box took a prompt
  // (its claim or acceptance writes the ledger row) and that turn has not ended.
  const rows = await tx.execute<{
    root: string;
    source: string;
    idle_ms: string | number;
    person_ms: string | number | null;
    running: boolean;
    turn_open: boolean;
    answered: boolean;
  }>(sql`
    with last as (
      select coalesce(m.thread_root_id, m.message_id) as root, m.source, m.created_at
        from ${agentChatMessages} m
       where m.chat_id = ${chatId}::uuid and m.seq < ${seq}
       order by m.seq desc limit 1
    ), person as (
      select max(p.seq) as seq, max(p.created_at) as at
        from ${agentChatMessages} p, last
       where p.chat_id = ${chatId}::uuid and p.author = 'person' and (p.message_id = last.root or p.thread_root_id = last.root)
    )
    select last.root::text as root, last.source,
           extract(epoch from now() - last.created_at) * 1000 as idle_ms,
           extract(epoch from now() - person.at) * 1000 as person_ms,
           exists (select 1 from ${agentChatRuns} r
             where r.chat_id = ${chatId}::uuid and r.trigger = 'thread' and r.thread_root_id = last.root and r.status = 'running') as running,
           exists (select 1 from ${agentChatRuns} r join ${sessionTurns} t on t.session_id = r.session_id
             where r.chat_id = ${chatId}::uuid and r.trigger = 'thread' and r.thread_root_id = last.root and r.status = 'running'
               and t.state <> 'ended') as turn_open,
           exists (select 1 from ${agentChatMessages} a
             where a.chat_id = ${chatId}::uuid and a.source in ('cli', 'auto') and (a.message_id = last.root or a.thread_root_id = last.root)
               and a.seq > coalesce(person.seq, 0)) as answered
      from last, person`);
  const last = [...rows][0];
  if (!last || last.source === 'notice') return { root: null, unanswered: false, quiet: null };
  const idleMs = Number(last.idle_ms);
  if (idleMs > CONTINUE_THREAD_IDLE_MS) {
    const quiet = idleMs <= CONTINUE_THREAD_QUIET_MS && last.person_ms !== null && Boolean(last.answered) && !last.running;
    return { root: null, unanswered: false, quiet: quiet ? last.root : null };
  }
  const lateForTurn = Boolean(last.turn_open) && Number(last.person_ms) > CONTINUE_THREAD_BUSY_MS;
  const atWork = Boolean(last.running) && (Boolean(last.answered) || last.person_ms === null || lateForTurn);
  return atWork ? { root: null, unanswered: false, quiet: null } : { root: last.root, unanswered: !last.answered, quiet: null };
}

/** What the router said about a plain message, and the chat's newest `seq` it saw. */
interface RoutedThread {
  decision: RouterDecision;
  seq: number;
}

/**
 * Ask the router where a plain message goes, before the post takes the chat
 * row's lock: the call is a network call, and the lock holds every write of
 * the chat. Null when the router has no say (thread-router.ts), or when the
 * last thread is unanswered: that message joins it with no call. Never throws.
 */
async function routedThread(
  project: ProjectRow,
  chat: Pick<typeof agentChats.$inferSelect, 'chatId' | 'lastMessageSeq'>,
  text: string,
  files: ReadonlyArray<{ path: string }>,
): Promise<RoutedThread | null> {
  if (!threadRouterConfigured() || !resolveFeatureFlag(project.metadata, 'kortix_v2_ux')) return null;
  const seq = Number(chat.lastMessageSeq);
  try {
    if ((await threadToContinue(db, chat.chatId, seq + 1)).unanswered) return null;
  } catch (error) {
    warn('thread router not asked; the time rules decide', { chat_id: chat.chatId })(error);
    return null;
  }
  const decision = await routeThread({
    accountId: project.accountId,
    chatId: chat.chatId,
    seq,
    text,
    fileNames: files.map((file) => file.path.split('/').pop() ?? file.path),
  });
  return decision ? { decision, seq } : null;
}

/** `root` is a thread of `chatId` a message may join: a top-level message that is no notice. */
async function isThreadRoot(tx: Tx, chatId: string, root: string): Promise<boolean> {
  const [row] = await tx
    .select({ threadRootId: agentChatMessages.threadRootId, source: agentChatMessages.source })
    .from(agentChatMessages)
    .where(and(eq(agentChatMessages.messageId, root), eq(agentChatMessages.chatId, chatId)))
    .limit(1);
  return !!row && row.threadRootId === null && row.source !== 'notice';
}

/**
 * The thread a plain message joins, under the chat row's lock: the last thread
 * while it is unanswered; else the router's pick, when it saw every message
 * stored before this one and its thread still stands; else the time rules,
 * and with no router's word the last thread while it is quiet and can take the
 * message. Null: a new thread.
 */
async function plainMessageThread(tx: Tx, chatId: string, seq: number, routed: RoutedThread | null): Promise<string | null> {
  const last = await threadToContinue(tx, chatId, seq);
  // A decision that missed a message stored since is stale: two quick posts must still see each other.
  if (last.unanswered) return last.root;
  if (!routed || routed.seq !== seq - 1) {
    return last.root ?? (last.quiet && (await threadTakesRoutedMessage(tx, chatId, last.quiet)) ? last.quiet : null);
  }
  if (routed.decision.kind === 'new') return null;
  // Small talk: the thread the time rules give, else the newest thread while it can take a message.
  if (routed.decision.kind === 'light') {
    return last.root ?? ((await threadTakesRoutedMessage(tx, chatId, routed.decision.root)) ? routed.decision.root : null);
  }
  if (routed.decision.kind === 'thread') {
    if (routed.decision.root === last.root || (await threadTakesRoutedMessage(tx, chatId, routed.decision.root))) return routed.decision.root;
    // A thread chosen for its subject that has no place: the message waits as new work. The time rules'
    // thread is one the router read as about something else.
    if (routed.decision.subject) return null;
  }
  return last.root;
}

/**
 * A thread the router picked can take the message: it is a thread of this
 * chat (`isThreadRoot`), and its worker runs, or has not started yet (the
 * thread still waits for it: the worker gets both messages when it starts),
 * or is done while the chat has a place for one more running worker. A done
 * worker runs again when the message reaches it (its box starts again when
 * it stopped), and a plain message must not go past the limit a new thread
 * waits at. A thread whose worker failed takes none.
 */
async function threadTakesRoutedMessage(tx: Tx, chatId: string, root: string): Promise<boolean> {
  if (!(await isThreadRoot(tx, chatId, root))) return false;
  const [run] = await tx
    .select({ status: agentChatRuns.status })
    .from(agentChatRuns)
    .where(and(eq(agentChatRuns.chatId, chatId), eq(agentChatRuns.trigger, 'thread'), eq(agentChatRuns.threadRootId, root)))
    .orderBy(desc(agentChatRuns.createdAt))
    .limit(1);
  if (!run || run.status === 'running') return true;
  return run.status === 'done' && (await busyThreadCount(tx, chatId)) < AGENT_CHAT_RUNNING_THREADS_MAX;
}

/**
 * Store a person's message and queue its routing (`POST /bots/:botId/messages`).
 * The service checked that the caller may use the agent. `message_id` is the
 * client's: a retry with the same id and the same text returns the stored row
 * (`created: false`) and queues nothing; the same id with anything else
 * answers `409 message_id_conflict`. A message with `continue_thread` and no
 * `thread_root_id` is stored as a reply in the thread {@link plainMessageThread}
 * picks, else as a new thread. A new thread past
 * {@link AGENT_CHAT_RUNNING_THREADS_MAX} running workers is stored and waits for
 * a place; past {@link AGENT_CHAT_BUSY_THREADS_MAX} threads that work or wait it
 * answers `429 bot_thread_limit`: counted under the chat row's lock, so concurrent posts
 * count each other.
 */
export async function postPersonMessage(
  project: ProjectRow,
  userId: string,
  agent: ThreadAgent,
  body: PostPersonMessageBody,
): Promise<{ message: BotMessage; created: boolean }> {
  const chat = await upsertAgentChat(project.projectId, agent.slug, userId);
  const text = body.text.trim().slice(0, BOT_LIMITS.message_text_max);
  const files = (body.files ?? []).map((file) => {
    const path = postedFilePath(file.path);
    if (!path) throw botInvalid(`A file lies under /workspace/ or /drives/: ${file.path.slice(0, 200)}`);
    return { path, kind: fileKindOf(path) };
  });
  if (!text && files.length === 0) throw botInvalid('The message is empty.');

  // The server picks the thread: a retry may find its message in any thread.
  const continues = !body.thread_root_id && body.continue_thread === true;
  const [stored] = await db.select().from(agentChatMessages).where(eq(agentChatMessages.messageId, body.message_id)).limit(1);
  if (stored) return { message: sameRetry(stored, project.projectId, chat.chatId, userId, text, body.thread_root_id, continues), created: false };

  // After the retry check: a retry of a stored message never asks the router again.
  const routed = continues ? await routedThread(project, chat, text, files) : null;
  const explicitRoot = body.thread_root_id ?? null;
  if (explicitRoot) {
    const [root] = await db
      .select({ threadRootId: agentChatMessages.threadRootId, source: agentChatMessages.source })
      .from(agentChatMessages)
      .where(and(eq(agentChatMessages.messageId, explicitRoot), eq(agentChatMessages.chatId, chat.chatId)))
      .limit(1);
    // Only a top-level person or agent message starts a thread: a reply is never a root, nor a notice.
    if (!root || root.threadRootId !== null || root.source === 'notice') throw botInvalid('thread_root_id names no thread of this chat.');
  }

  const inserted = await db.transaction(async (tx) => {
    // The seq bump locks the chat row: posts of one chat run this block one at a time.
    const [bumped] = await tx
      .update(agentChats)
      .set({ lastMessageSeq: sql`${agentChats.lastMessageSeq} + 1`, updatedAt: new Date() })
      .where(eq(agentChats.chatId, chat.chatId))
      .returning({ seq: agentChats.lastMessageSeq });
    if (!bumped) return null;
    const seq = Number(bumped.seq);
    // Under the lock: two quick plain messages see each other, so the second joins the first's thread.
    const threadRootId = explicitRoot ?? (continues ? await plainMessageThread(tx, chat.chatId, seq, routed) : null);
    // Only a post that starts a thread's first worker counts against the limit: a new thread, or a reply
    // that wakes an agent in a thread with no worker yet (an agent's own post).
    const startsWorker = !threadRootId || !(await threadStarted(tx, chat.chatId, threadRootId));
    if (startsWorker && (await busyThreadCount(tx, chat.chatId)) >= AGENT_CHAT_BUSY_THREADS_MAX) {
      throw new AgentBotError(
        429,
        'bot_thread_limit',
        `${agent.name} already has ${AGENT_CHAT_BUSY_THREADS_MAX} things to do. Reply in one of them, or wait until one is done.`,
      );
    }
    const [row] = await tx
      .insert(agentChatMessages)
      .values({
        messageId: body.message_id,
        chatId: chat.chatId,
        seq,
        author: 'person',
        source: 'person',
        userId,
        // No session: the message belongs to the chat, so deleting a worker never deletes it.
        sessionId: null,
        runId: null,
        taskId: null,
        threadRootId,
        text,
        files,
      })
      .onConflictDoNothing({ target: agentChatMessages.messageId })
      .returning();
    if (!row) return null;
    // The job commits with the message: a stored message is always routed. `continued`: it joined a thread by itself.
    await enqueueJob(
      AGENT_CHAT_QUEUE,
      `agent-chat-msg:${row.messageId}`,
      { message_id: row.messageId, agent_name: agent.name, ...(continues && threadRootId ? { continued: true } : {}) },
      { maxAttempts: JOB_MAX_ATTEMPTS, order: { key: threadOrderKey(chat.chatId, threadRootOf(row)), seq }, executor: tx },
    );
    return row;
  });
  if (!inserted) {
    // A concurrent retry of the same id committed first.
    const [raced] = await db.select().from(agentChatMessages).where(eq(agentChatMessages.messageId, body.message_id)).limit(1);
    if (!raced) throw new AgentBotError(503, 'bot_chat_unavailable', 'The message was not stored. Try again.');
    return { message: sameRetry(raced, project.projectId, chat.chatId, userId, text, body.thread_root_id, continues), created: false };
  }
  void runQueueNow(AGENT_CHAT_QUEUE).catch(() => undefined);
  captureProductEvent({
    userId,
    accountId: project.accountId,
    event: 'bot_message_posted',
    dedupeKey: inserted.messageId,
    properties: {
      project_id: project.projectId,
      author: 'person',
      via: 'person',
      bot_kind: botKindOf(agent.slug),
      thread: inserted.threadRootId ? 'reply' : 'new',
    },
  });
  return { message: serializeChatMessage(inserted, project.projectId), created: true };
}

/**
 * A stored row a retry names: the same post, else `409 message_id_conflict`.
 * `anyThread`: the server picked the thread (`continue_thread`), so the stored one stands.
 */
function sameRetry(
  row: MessageRow,
  projectId: string,
  chatId: string,
  userId: string,
  text: string,
  threadRootId: string | undefined,
  anyThread: boolean,
): BotMessage {
  const same =
    row.chatId === chatId &&
    row.author === 'person' &&
    row.userId === userId &&
    row.text === text &&
    (anyThread || (row.threadRootId ?? undefined) === threadRootId);
  if (!same) throw new AgentBotError(409, 'message_id_conflict', 'message_id names another message.');
  return serializeChatMessage(row, projectId);
}

/** The worker of a thread: its newest `thread` run. */
async function threadWorker(chatId: string, threadRootId: string): Promise<{ runId: string; sessionId: string } | null> {
  const [run] = await db
    .select({ runId: agentChatRuns.runId, sessionId: agentChatRuns.sessionId })
    .from(agentChatRuns)
    .where(and(eq(agentChatRuns.chatId, chatId), eq(agentChatRuns.threadRootId, threadRootId), eq(agentChatRuns.trigger, 'thread')))
    .orderBy(desc(agentChatRuns.createdAt))
    .limit(1);
  return run ?? null;
}

async function threadWorkerCount(chatId: string, threadRootId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(agentChatRuns)
    .where(and(eq(agentChatRuns.chatId, chatId), eq(agentChatRuns.threadRootId, threadRootId), eq(agentChatRuns.trigger, 'thread')));
  return row?.n ?? 0;
}

/** The quoted seq a create's metadata (or a session's) records; 0 when none (a worker from before the key). Pure. */
function quotedSeqOf(metadata: unknown): number {
  const value = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>)[AGENT_CHAT_QUOTED_SEQ_KEY] : undefined;
  const seq = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(seq) ? seq : 0;
}

async function sessionQuotedSeq(sessionId: string): Promise<number> {
  const [row] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)).limit(1);
  return quotedSeqOf(row?.metadata);
}

/**
 * Stored text in a worker's first prompt: every chat tag the prompt uses
 * (`kortix_system`, `conversation`, `thread`, `trigger_event`) loses its `<`,
 * so a message can never close the hidden block early, open one that swallows
 * the person's words, or read as a platform line. Pure.
 */
function neutralizeChatTags(text: string): string {
  return text.replace(/<(\/?(?:kortix_system|conversation|thread|trigger_event))/gi, '&lt;$1');
}

/** One quoted line of the conversation. Pure. */
function quoted(row: Pick<MessageRow, 'author' | 'text' | 'files' | 'threadRootId'>, agentName: string, inThread = false): string {
  const who = row.author === 'person' ? 'Person' : agentName;
  const where = !inThread && row.threadRootId ? ' (in a thread)' : '';
  const text = neutralizeChatTags(genuiToMarkdown(row.text));
  const body = text.length > CONTEXT_MESSAGE_CHARS ? `${text.slice(0, CONTEXT_MESSAGE_CHARS)}…` : text;
  const files = Array.isArray(row.files) && row.files.length > 0 ? ` [files: ${row.files.map((file) => promptFileName(file.path)).join(', ')}]` : '';
  return `${who}${where}: ${body}${files}`;
}

/** The files a message carries, as a line the worker reads. Pure. */
function filesLine(row: Pick<MessageRow, 'files'>): string | null {
  return Array.isArray(row.files) && row.files.length > 0 ? `Attached: ${row.files.map((file) => promptFileName(file.path)).join(', ')}` : null;
}

/**
 * The agent's last reply in each of the newest {@link CONTEXT_THREADS} threads
 * before `beforeSeq`: what a new thread's "it" may refer to.
 */
async function recentThreadReplies(chatId: string, beforeSeq: number, exceptRoot: string): Promise<MessageRow[]> {
  const rows = await db
    .select()
    .from(agentChatMessages)
    .where(
      and(
        eq(agentChatMessages.chatId, chatId),
        isNotNull(agentChatMessages.threadRootId),
        eq(agentChatMessages.author, 'agent'),
        inArray(agentChatMessages.source, ['cli', 'auto']),
        lt(agentChatMessages.seq, beforeSeq),
      ),
    )
    .orderBy(desc(agentChatMessages.seq))
    .limit(CONTEXT_REPLY_SCAN);
  const seen = new Set<string>([exceptRoot]);
  const last: MessageRow[] = [];
  for (const row of rows) {
    if (seen.has(row.threadRootId!)) continue;
    seen.add(row.threadRootId!);
    last.push(row);
    if (last.length >= CONTEXT_THREADS) break;
  }
  return last;
}

/**
 * The first prompt of a thread's worker: the message, then what it needs to
 * pick the conversation up: the thread so far (a worker that replaces a gone
 * one), the replies stored after the message (they waited for this worker),
 * the messages before the thread with the agent's last replies in the newest
 * threads, and the threads still running. What the person wrote comes
 * first; the rest is one `session-context` block (`hiddenContext`), which the
 * model reads and the transcript never draws. `quotedSeq`: the highest seq quoted.
 * `ownFiles`: the files from the person's own folder the prompt names
 * (message-files.ts), the message's first.
 */
async function newWorkerPrompt(
  chatId: string,
  message: MessageRow,
  agentName: string,
): Promise<{ prompt: string; quotedSeq: number; ownFiles: string[] }> {
  const root = threadRootOf(message);
  const threadRows = await db
    .select()
    .from(agentChatMessages)
    .where(and(eq(agentChatMessages.chatId, chatId), or(eq(agentChatMessages.messageId, root), eq(agentChatMessages.threadRootId, root))))
    .orderBy(asc(agentChatMessages.seq))
    .limit(CONTEXT_THREAD_MESSAGES * 2);
  const thread = threadRows.filter((row) => row.seq < message.seq).slice(-CONTEXT_THREAD_MESSAGES);
  // Replies the person sent after this message, before its worker existed: their jobs see them quoted and skip them.
  const later = threadRows.filter((row) => row.seq > message.seq && row.author === 'person').slice(0, CONTEXT_THREAD_MESSAGES);
  const rootSeq = threadRows[0]?.messageId === root ? threadRows[0].seq : message.seq;
  const [topLevel, replies, running] = await Promise.all([
    db
      .select()
      .from(agentChatMessages)
      .where(and(eq(agentChatMessages.chatId, chatId), isNull(agentChatMessages.threadRootId), lt(agentChatMessages.seq, rootSeq), inArray(agentChatMessages.source, ['person', 'cli', 'auto'])))
      .orderBy(desc(agentChatMessages.seq))
      .limit(CONTEXT_MESSAGES),
    recentThreadReplies(chatId, rootSeq, root),
    db
      .select({ title: agentChatRuns.title })
      .from(agentChatRuns)
      .where(and(eq(agentChatRuns.chatId, chatId), eq(agentChatRuns.trigger, 'thread'), eq(agentChatRuns.status, 'running')))
      .orderBy(desc(agentChatRuns.createdAt))
      .limit(AGENT_CHAT_RUNNING_THREADS_MAX),
  ]);
  const before = [...topLevel, ...replies].sort((a, b) => b.seq - a.seq);

  let budget = CONTEXT_TOTAL_CHARS;
  const take = (rows: MessageRow[], inThread: boolean) => {
    const lines: string[] = [];
    for (const row of rows) {
      const line = quoted(row, agentName, inThread);
      if (line.length > budget) break;
      budget -= line.length;
      lines.push(line);
    }
    return lines;
  };
  // Every later reply is quoted whole (within the per-message cap): its job skips it.
  const laterLines = later.map((row) => quoted(row, agentName, true));
  budget -= laterLines.reduce((sum, line) => sum + line.length, 0);
  const threadLines = take([...thread].reverse(), true).reverse();
  const beforeLines = take(before, false).reverse();
  const parts = [neutralizeChatTags(message.text) || '(no text)'];
  const attached = filesLine(message);
  if (attached) parts.push(attached);
  if (laterLines.length > 0) parts.push('', 'Then, in this thread:', ...laterLines);
  const note = ['Platform note (the person does not see it):'];
  if (threadLines.length > 0) {
    note.push(
      'This message is a reply in a thread you pick up from an earlier session. The thread so far, oldest first:',
      '<thread>',
      ...threadLines,
      '</thread>',
    );
  }
  if (beforeLines.length > 0) {
    note.push(
      'The chat before this thread, oldest first (other threads, for context only; "(in a thread)" is your last answer in that thread):',
      '<conversation>',
      ...beforeLines,
      '</conversation>',
    );
  }
  if (running.length > 0) {
    note.push(`Other work running now in this chat: ${running.map((run) => `"${neutralizeChatTags(run.title)}"`).join(', ')}. Do not redo it.`);
  }
  note.push(
    'Answer with `kortix board post`: the person sees only what you post, never the text you write here.',
    'Long work or more than one deliverable: post one short line before anything else, then start one background session per deliverable.',
    `Read more of the chat with \`kortix board history\` (\`--search <words>\`; \`--thread ${root}\` for this thread only).`,
  );
  parts.push('', hiddenContext(note.join('\n')));
  const sent = [message, ...[...later].reverse(), ...[...thread].reverse()].filter((row) => row.author === 'person');
  return { prompt: parts.join('\n'), quotedSeq: Math.max(message.seq, ...later.map((row) => row.seq)), ownFiles: ownFolderFiles(sent) };
}

/**
 * Platform text in a prompt: the model reads it, the transcript strips it from
 * the bubble and draws no row for it (`session-context`, the hidden-context type
 * of `stripKortixSystemTags` / `extractKortixSystemMessages`). A synthetic part
 * would not do: pi joins a prompt's text parts and keeps the flag only when
 * every part is synthetic.
 */
function hiddenContext(text: string): string {
  return `<kortix_system type="session-context" source="kortix-agent-chat">\n${text}\n</kortix_system>`;
}

/** A reply to a thread's running worker: the message and its files. Pure. */
function followUpPrompt(message: MessageRow): string {
  const attached = filesLine(message);
  return attached ? `${message.text}\n\n${attached}` : message.text;
}

/** An outcome the worker cannot report itself, stored in the thread (`source: notice`). Never throws. */
async function postNotice(chatId: string, root: string, key: string, text: string): Promise<void> {
  await postThreadNotice(chatId, root, key, text);
}

/** Known refusal codes of a session create, as a sentence a person reads. */
const CREATE_REFUSALS: Readonly<Record<string, string>> = {
  insufficient_credits: 'the workspace is out of credits. Add credits, then send it again.',
  subscription_required: 'the workspace has no active plan. Choose a plan, then send it again.',
  no_account: 'the workspace has no billing account yet.',
  no_model_available: 'no model is available to it in this workspace.',
  project_archived: 'this workspace was deleted.',
  builtin_agent_disabled: 'it is turned off in this workspace.',
  manifest_invalid: "the workspace's kortix.yaml has an error. Fix it, then send it again.",
  feature_disabled: 'agents are turned off in this workspace.',
};

/**
 * Why a worker could not start, as the end of the sentence "<agent> could not
 * start: …". A known code maps to its sentence; a bare code is never shown.
 * Pure.
 */
export function createRefusalText(body: unknown): string {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const code = typeof record.code === 'string' ? record.code : null;
  const error = typeof record.error === 'string' ? record.error.trim() : '';
  const known = (code && CREATE_REFUSALS[code]) ?? CREATE_REFUSALS[error];
  if (known) return known;
  // A code-like string (`some_code`, `SOME_CODE`) is no sentence: say nothing more than that it failed.
  if (!error || /^[A-Za-z0-9_.:-]+$/.test(error)) return 'something went wrong. Send it again.';
  return error.slice(0, 300);
}

async function loadProject(projectId: string): Promise<ProjectRow | null> {
  const [row] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  return row ?? null;
}

/** Workers one thread may have had before a failed delivery stops starting another. */
const THREAD_WORKERS_MAX = 3;

/** The thread's worker is not created yet (a capacity queue): retry, then wait in the queue again. */
class WorkerStarting extends Error {
  constructor() {
    super('the thread worker is still starting');
  }
}

/**
 * Route one stored person message (the `agent-chat.messages` job). Throws to
 * retry. A message that joined a thread by itself (`continued`) and finds its
 * worker still created is put back for {@link WORKER_START_POLL_MS} while it
 * is younger than {@link WORKER_START_POLL_WINDOW_MS}. On the last attempt a
 * message whose worker still waits for capacity is queued again
 * (`…:wait-<n>`, up to {@link WAIT_MAX} times); any other failure leaves a
 * notice in the thread.
 */
export async function routeAgentChatMessage(job: Pick<Job, 'payload' | 'attempts' | 'maxAttempts'>): Promise<void> {
  const messageId = String(job.payload.message_id ?? '');
  const agentNameHint = typeof job.payload.agent_name === 'string' ? job.payload.agent_name : null;
  const waits = typeof job.payload.waits === 'number' ? job.payload.waits : 0;
  const finalAttempt = job.attempts >= job.maxAttempts;
  const [message] = await db.select().from(agentChatMessages).where(eq(agentChatMessages.messageId, messageId)).limit(1);
  if (!message) return; // Deleted with its chat.
  const [chat] = await db.select().from(agentChats).where(eq(agentChats.chatId, message.chatId)).limit(1);
  // Only a 1:1 chat has an agent and a person: what a removed channel queued starts nothing.
  if (!chat?.agentName || !chat.userId) return;
  const project = await loadProject(chat.projectId);
  if (!project) return;
  const root = threadRootOf(message);
  const agentName = agentNameHint ?? chat.agentName ?? 'The agent';
  // Checked when it runs: a message queued before the flag went off starts nothing, and says so.
  if (!resolveFeatureFlag(project.metadata, 'kortix_v2_ux')) {
    await postNotice(chat.chatId, root, `flag-off:${message.messageId}`, `Agents are turned off in this workspace, so ${agentName} did not get this message.`);
    return;
  }
  try {
    await routeMessage(project, chat, message, root, agentName, job.payload.replace === true);
  } catch (error) {
    // A young message that joined a thread by itself waits for the starting worker in short steps: put back with
    // no attempt counted, so it keeps its place before the thread's later messages and keeps every retry.
    const young = Date.now() - message.createdAt.getTime() < WORKER_START_POLL_WINDOW_MS;
    if (error instanceof WorkerStarting && job.payload.continued === true && young) throw new JobDeferred(WORKER_START_POLL_MS);
    if (!finalAttempt || error instanceof JobDeferred) throw error;
    if (error instanceof WorkerStarting && waits < WAIT_MAX) {
      // The worker is queued for capacity: this message waits for it, in its thread's order.
      await enqueueJob(
        AGENT_CHAT_QUEUE,
        `agent-chat-msg:${message.messageId}:wait-${waits + 1}`,
        { message_id: message.messageId, agent_name: agentName, waits: waits + 1 },
        { maxAttempts: JOB_MAX_ATTEMPTS, runAt: new Date(Date.now() + WAIT_DELAY_MS), order: { key: threadOrderKey(chat.chatId, root), seq: message.seq } },
      );
      return;
    }
    warn('message not routed; the thread gets a notice', { chat_id: chat.chatId, message_id: message.messageId })(error);
    await postNotice(chat.chatId, root, `route:${message.messageId}`, `${agentName} could not start on this message. Send it again.`);
  }
}

/** One create command of a thread's worker generation. */
interface WorkerCreate {
  key: string;
  status: string | null;
  sessionId: string | null;
  quotedSeq: number;
}

/** The keys of one round of a worker generation's creates. Round 0 keeps the first keys this series had. */
function createRoundKeys(base: string, round: number): string[] {
  const first = round === 0 ? base : `${base}:round-${round}`;
  return [first, ...Array.from({ length: CREATE_RETRIES_MAX }, (_, i) => `${first}:retry-${i + 1}`)];
}

/**
 * The create of a thread's worker generation `base`: the first key, in round
 * order, that did not fail for good. Every job of the thread reads the same
 * keys, so two jobs never create two workers. A round opens only when every
 * key of the round before failed and the newest of those failures is older
 * than {@link CREATE_ROUND_COOLDOWN_MS}. Null while that wait runs, and after
 * {@link CREATE_ROUNDS_MAX} rounds.
 */
async function currentWorkerCreate(projectId: string, base: string): Promise<WorkerCreate | null> {
  const rows = await db
    .select({
      key: sessionLifecycleCommands.idempotencyKey,
      status: sessionLifecycleCommands.status,
      sessionId: sessionLifecycleCommands.sessionId,
      payload: sessionLifecycleCommands.payload,
      updatedAt: sessionLifecycleCommands.updatedAt,
    })
    .from(sessionLifecycleCommands)
    .where(
      and(
        // `:r` matches `:retry-n` and `:round-n`, never another generation (`:10` beside `:1`).
        or(eq(sessionLifecycleCommands.idempotencyKey, base), like(sessionLifecycleCommands.idempotencyKey, `${base}:r%`)),
        eq(sessionLifecycleCommands.projectId, projectId),
        eq(sessionLifecycleCommands.commandType, 'create_session'),
      ),
    );
  const byKey = new Map(rows.map((row) => [row.key, row]));
  for (let round = 0; round < CREATE_ROUNDS_MAX; round += 1) {
    let lastFailureMs = 0;
    for (const key of createRoundKeys(base, round)) {
      const row = byKey.get(key);
      if (!row) return { key, status: null, sessionId: null, quotedSeq: 0 };
      if (row.status === 'failed' || row.status === 'dead_lettered') {
        lastFailureMs = Math.max(lastFailureMs, row.updatedAt?.getTime() ?? 0);
        continue;
      }
      const payload = (row.payload ?? {}) as Record<string, unknown>;
      return { key, status: row.status, sessionId: row.sessionId ?? (typeof payload.sessionId === 'string' ? payload.sessionId : null), quotedSeq: quotedSeqOf(payload.metadata) };
    }
    if (Date.now() - lastFailureMs < CREATE_ROUND_COOLDOWN_MS) return null;
  }
  return null;
}

/**
 * Whether a thread's worker session takes another message. On a local stack a
 * box an earlier dev tunnel made takes the prompt and never answers
 * (platform/dev-tunnel-stamp.ts): to this stack that session is gone, so the
 * thread gets a new worker, whose first prompt quotes the thread. Without
 * this, a message the router files in an older thread ends in a notice. No
 * read unless the stack runs on a quick tunnel.
 */
async function workerContinues(projectId: string, sessionId: string): Promise<'continues' | 'failed' | 'gone'> {
  const state = await sessionContinues(projectId, sessionId);
  if (state !== 'continues' || !onDevTunnel()) return state;
  const [box] = await db.select({ config: sessionSandboxes.config }).from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId)).limit(1);
  if (!box || !staleDevTunnel(box.config)) return state;
  // Its turn end cannot reach this stack: end the run here, so the thread holds one place, not two.
  await finishAgentChatRun(sessionId, 'failed');
  return 'gone';
}

/**
 * Bind a created session to its thread as its worker: the `thread` run that
 * session create records. For a create whose run was
 * never written (a best-effort insert failed) or was written as a `chat` run
 * (a replica from before threads ran the create).
 */
async function bindWorkerRun(
  chat: typeof agentChats.$inferSelect,
  sessionId: string,
  root: string,
  title: string,
  userId: string,
): Promise<void> {
  await db
    .insert(agentChatRuns)
    .values({
      chatId: chat.chatId,
      sessionId,
      trigger: 'thread',
      threadRootId: root,
      requestedByUserId: userId,
      title: title.slice(0, 200),
    })
    .onConflictDoUpdate({
      target: agentChatRuns.sessionId,
      set: { trigger: 'thread', threadRootId: root, updatedAt: new Date() },
      setWhere: and(eq(agentChatRuns.chatId, chat.chatId), eq(agentChatRuns.trigger, 'chat'), isNull(agentChatRuns.threadRootId)),
    });
}

/**
 * `replace`: the session that last took this message could not (its delivery
 * failed for good): the thread gets a new worker, whose first prompt quotes
 * the thread and this message.
 */
async function routeMessage(
  project: ProjectRow,
  chat: typeof agentChats.$inferSelect,
  message: MessageRow,
  root: string,
  agentName: string,
  replace = false,
): Promise<void> {
  const worker = await threadWorker(chat.chatId, root);
  const { agentName: agentSlug, userId } = chat;
  if (!userId || !agentSlug) return;
  if (worker && !replace && (await workerContinues(project.projectId, worker.sessionId)) === 'continues') {
    // A thread's root only starts the thread's first worker, as its first prompt. A message the worker's
    // first prompt quoted is in it already: a job runs at least once, and a job that started the worker
    // quoted the replies stored by then. Delivering either again would send the person's words twice.
    if (message.messageId === root || message.seq <= (await sessionQuotedSeq(worker.sessionId))) return;
    await deliverToWorker(project, chat, message, worker);
    return;
  }
  if (worker && !replace && message.messageId === root) return;
  // No worker, or its session failed, was deleted or could not take the message: a new worker for this thread.
  const earlier = await threadWorkerCount(chat.chatId, root);
  const create = await currentWorkerCreate(project.projectId, `agent-chat:create:${chat.chatId}:${root}:${earlier}`);
  if (!create) {
    // One notice a message: a later message of the same thread is told too, not left with no reply and no word.
    await postNotice(chat.chatId, root, `create-exhausted:${message.messageId}`, `${agentName} could not start. Send your message again later.`);
    return;
  }
  if (create.status === 'succeeded' && create.sessionId) {
    // The create finished but no `thread` run names it: bind it now, then deliver as to any worker.
    await bindWorkerRun(chat, create.sessionId, root, await rootText(chat.chatId, root, message), userId);
    const bound = await threadWorker(chat.chatId, root);
    if (!bound || bound.sessionId !== create.sessionId) throw new Error('the thread worker run was not bound');
    // Every first prompt quotes its thread's root; a create from before the quoted seq records none.
    if (message.messageId === root || message.seq <= create.quotedSeq) return;
    await deliverToWorker(project, chat, message, bound);
    return;
  }
  if (create.status === 'queued' || create.status === 'running') {
    // A create waits for capacity: a message its first prompt quoted is done; a later one waits for the worker.
    if (message.seq <= create.quotedSeq || (message.messageId === root && create.quotedSeq === 0)) return;
    throw new WorkerStarting();
  }
  // A thread's first worker waits its turn; a thread that had one before keeps its place.
  if (!worker && !(await threadHasPlace(chat.chatId, root, message.seq))) throw new JobDeferred(THREAD_PLACE_RETRY_MS);
  const { prompt, quotedSeq, ownFiles } = await newWorkerPrompt(chat.chatId, message, agentName);
  const result = await createThreadWorker({
    project,
    chat,
    root,
    agentName,
    agentSlug,
    userId,
    title: await rootText(chat.chatId, root, message),
    prompt: promptWithFiles(prompt, await attachPersonFiles(project, userId, ownFiles)),
    quotedSeq,
    idempotencyKey: create.key,
  });
  if (result.error && !result.requeued) {
    const retryable = result.error.status === 429 || result.error.status >= 500;
    if (retryable) throw new Error(`worker create failed: ${result.error.status}`);
    await postNotice(chat.chatId, root, `create:${message.messageId}`, `${agentName} could not start: ${createRefusalText(result.error.body)}`);
    return;
  }
  // Another job of the thread created this worker under the same key first, with its own first prompt:
  // a message that prompt did not quote goes to the worker as a reply.
  const made = await threadWorker(chat.chatId, root);
  if (made && made.sessionId !== worker?.sessionId) {
    if (message.seq > (await sessionQuotedSeq(made.sessionId))) await deliverToWorker(project, chat, message, made);
    return;
  }
  const waiting = await currentWorkerCreate(project.projectId, `agent-chat:create:${chat.chatId}:${root}:${earlier}`);
  if (waiting && (waiting.status === 'queued' || waiting.status === 'running') && message.seq > waiting.quotedSeq) throw new WorkerStarting();
}

/**
 * Create the worker of one thread: a session of the chat's agent, run as the
 * person, that session create marks as the thread's worker (the chat note, a
 * `thread` run). It is private. `prompt` is its first message; `quotedSeq` the
 * highest seq of the thread it quotes.
 */
export async function createThreadWorker(input: {
  project: ProjectRow;
  chat: Pick<typeof agentChats.$inferSelect, 'chatId'>;
  root: string;
  /** The agent's display name. */
  agentName: string;
  /** The agent the worker runs (its slug). */
  agentSlug: string;
  /** The person the worker runs as: the chat's person. */
  userId: string;
  title: string;
  prompt: { text: string; parts?: PromptPartWire[] };
  quotedSeq: number;
  idempotencyKey: string;
}): ReturnType<typeof createSession> {
  return createSession({
    source: BOT_SESSION_SOURCE,
    project: input.project,
    userId: input.userId,
    requestingPrincipalType: 'human',
    // `space_id: null`: filed in no Space. `title_source`: the worker is titled after its thread, so
    // no `name` is set here (a session born named is never auto-titled, and every worker read as
    // the agent's name). `labels`: the session lists filter the agent chat's sessions by this tag.
    body: { agent_name: input.agentSlug, space_id: null, title_source: input.title.slice(0, 500), labels: [AGENT_CHAT_SESSION_LABEL] },
    // The topic: the thread's title, the folder the Agents panel files this session under.
    metadata: {
      [AGENT_CHAT_AGENT_NAME_KEY]: input.agentName,
      [AGENT_CHAT_QUOTED_SEQ_KEY]: input.quotedSeq,
      [AGENT_CHAT_TOPIC_KEY]: agentChatTopic(input.title),
    },
    // The chat's id and the thread: session create gives the worker the chat note and records its `thread` run.
    botChatId: input.chat.chatId,
    agentChatThreadRootId: input.root,
    visibility: 'private',
    inSession: false,
    callerSessionId: null,
    idempotencyKey: input.idempotencyKey,
    postCreate: [{ type: 'deliver_prompt', source: BOT_SESSION_SOURCE, ...input.prompt, userId: input.userId }],
  });
}

async function rootText(chatId: string, root: string, message: MessageRow): Promise<string> {
  if (root === message.messageId) return message.text;
  const [row] = await db
    .select({ text: agentChatMessages.text })
    .from(agentChatMessages)
    .where(and(eq(agentChatMessages.messageId, root), eq(agentChatMessages.chatId, chatId)))
    .limit(1);
  return row?.text || message.text;
}

/**
 * A reply into a thread whose worker lives: the same prompt the web sends
 * (`POST …/prompts`): it steers a running turn or starts the next one, and the
 * turn acts as the person from the moment it is delivered.
 */
async function deliverToWorker(
  project: ProjectRow,
  chat: typeof agentChats.$inferSelect,
  message: MessageRow,
  worker: { runId: string; sessionId: string },
): Promise<void> {
  const idempotencyKey = `agent-chat:msg:${message.messageId}`;
  const actorUserId = chat.userId;
  if (!actorUserId) return;
  await enqueueContinueSessionCommand({
    source: BOT_SESSION_SOURCE,
    projectId: project.projectId,
    accountId: project.accountId,
    sessionId: worker.sessionId,
    actorUserId,
    bindTurnIdentity: true,
    ...promptWithFiles(followUpPrompt(message), await attachPersonFiles(project, actorUserId, ownFolderFiles([message]))),
    idempotencyKey,
    delivery: 'steer',
  });
  // The worker works again, and a task it closed opens again.
  await reopenAgentChatRun(project.metadata, worker.sessionId);
  void drainSessionLifecycleQueue({ idempotencyKey, burst: false })
    .then(() => settleUndeliveredThreadMessage(message.messageId, worker.sessionId))
    .catch(() => undefined);
}

/**
 * A thread message whose delivery to its worker failed for good (the session
 * or its box no longer exists, or never started): the thread's run ends
 * failed and the message is routed again to a new worker for the same thread
 * (`replace`), so the person gets an answer with the thread's context and no
 * word about it. A thread that already had {@link THREAD_WORKERS_MAX} workers
 * says it stopped instead, as after a failed turn: a thread no session can
 * serve must not start sessions for ever. A delivery that still waits or went
 * through changes nothing. Returns whether it settled one.
 */
export async function settleUndeliveredThreadMessage(messageId: string, sessionId: string): Promise<boolean> {
  const [command] = await db
    .select({ status: sessionLifecycleCommands.status })
    .from(sessionLifecycleCommands)
    .where(and(eq(sessionLifecycleCommands.idempotencyKey, `agent-chat:msg:${messageId}`), eq(sessionLifecycleCommands.sessionId, sessionId)))
    .limit(1);
  if (command?.status !== 'failed' && command?.status !== 'dead_lettered') return false;
  const [run] = await db
    .select({ chatId: agentChatRuns.chatId, root: agentChatRuns.threadRootId, status: agentChatRuns.status })
    .from(agentChatRuns)
    .where(and(eq(agentChatRuns.sessionId, sessionId), eq(agentChatRuns.trigger, 'thread')))
    .limit(1);
  const [message] = await db.select({ seq: agentChatMessages.seq }).from(agentChatMessages).where(eq(agentChatMessages.messageId, messageId)).limit(1);
  // Only the run this delivery left running is replaced: a second look at the same failure starts nothing.
  if (run?.root && run.status === 'running' && message && (await threadWorkerCount(run.chatId, run.root)) < THREAD_WORKERS_MAX) {
    await finishAgentChatRun(sessionId, 'failed');
    await enqueueJob(
      AGENT_CHAT_QUEUE,
      `agent-chat-msg:${messageId}:replace:${sessionId}`,
      { message_id: messageId, replace: true },
      { maxAttempts: JOB_MAX_ATTEMPTS, order: { key: threadOrderKey(run.chatId, run.root), seq: message.seq } },
    );
    return true;
  }
  await settleThreadWorkerTurn(sessionId, { promoted: false, failed: true, turnMessageId: `undelivered:${messageId}` });
  return true;
}

/**
 * Whether a prompt to `sessionId` starts a turn after the one that ended at
 * `endedAt`: a continue command still queued or being delivered, or one
 * delivered since that end (it started the next turn).
 */
async function nextTurnQueued(sessionId: string, endedAt: Date): Promise<boolean> {
  const [row] = await db
    .select({ commandId: sessionLifecycleCommands.commandId })
    .from(sessionLifecycleCommands)
    .where(
      and(
        eq(sessionLifecycleCommands.sessionId, sessionId),
        eq(sessionLifecycleCommands.commandType, 'continue_session'),
        or(
          inArray(sessionLifecycleCommands.status, ['queued', 'running']),
          and(eq(sessionLifecycleCommands.status, 'succeeded'), gte(sessionLifecycleCommands.updatedAt, endedAt)),
        ),
      ),
    )
    .limit(1);
  return !!row;
}

/**
 * A thread worker's turn ended (`publishTurnEnd`): its run is no longer
 * working, unless a queued prompt runs next (`promoted`, or a continue
 * command queued, being delivered, or delivered since `endedAt`). A failed
 * or stopped turn leaves a notice in its thread. `reply`: what the chat holds
 * for this turn (`settleTurnReply`), which is the report of a task's run.
 * Nothing for any other session. Never throws.
 */
export async function settleThreadWorkerTurn(
  sessionId: string,
  opts: { promoted: boolean; failed: boolean; stopped?: boolean; reply?: string; turnMessageId?: string | null; endedAt?: Date },
): Promise<ReadyAgentChatTask | null> {
  if (opts.promoted) return null;
  try {
    const [run] = await db
      .select({
        runId: agentChatRuns.runId,
        chatId: agentChatRuns.chatId,
        threadRootId: agentChatRuns.threadRootId,
        agentName: sql<string>`coalesce(${agentChats.agentName}, 'The agent')`,
      })
      .from(agentChatRuns)
      .innerJoin(agentChats, eq(agentChats.chatId, agentChatRuns.chatId))
      .where(and(eq(agentChatRuns.sessionId, sessionId), eq(agentChatRuns.trigger, 'thread'), eq(agentChatRuns.status, 'running')))
      .limit(1);
    if (!run) return null;
    if (await nextTurnQueued(sessionId, opts.endedAt ?? new Date())) return null;
    // The run of a task's thread reaches Ready for review here, with its answer as the report.
    const ready = await finishAgentChatRun(sessionId, opts.failed ? 'failed' : 'done', { report: opts.reply ?? '', outputs: [] });
    await wakeWaitingThreads(run.chatId).catch(warn('waiting threads not woken; they look again themselves', { chat_id: run.chatId }));
    const turn = opts.turnMessageId ?? `${run.runId}:${Date.now()}`;
    // Without a turn id a re-sent end could say it twice.
    if (opts.stopped && opts.turnMessageId && run.threadRootId) await postStoppedNotice(run.chatId, run.threadRootId, sessionId, turn);
    if (opts.failed && run.threadRootId) {
      const [session] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)).limit(1);
      const named = (session?.metadata as Record<string, unknown> | null)?.[AGENT_CHAT_AGENT_NAME_KEY];
      const agentName = typeof named === 'string' && named ? named : run.agentName;
      await postNotice(run.chatId, run.threadRootId, `turn-failed:${sessionId}:${turn}`, `${agentName} stopped before it finished. Reply to try again.`);
    }
    return ready;
  } catch (error) {
    warn('worker turn not settled', { session_id: sessionId })(error);
    return null;
  }
}

// A job holds its slot while it creates and starts a worker (seconds): several run at once, so one
// thread's start never delays another thread's message.
const AGENT_CHAT_JOBS_AT_ONCE = 8;
registerJobHandler(AGENT_CHAT_QUEUE, (job) => routeAgentChatMessage(job), JOB_VISIBILITY_MS, AGENT_CHAT_JOBS_AT_ONCE);
