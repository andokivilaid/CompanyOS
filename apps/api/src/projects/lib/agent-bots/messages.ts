/**
 * The stored DM of a person's chat with a Bot (v1, flag `kortix_v2_ux`):
 * `agent_chat_messages`, apart from the sessions that do the work.
 *
 * - A `person` row: a prompt reached the chat's own session (web, mobile and
 *   CLI all send `POST …/sessions/:id/prompts`). Its `message_id` is the
 *   prompt's own id (`session_lifecycle_commands.command_id`), so a retried
 *   prompt stores it once; a cancel deletes it and an edit changes its text.
 * - An `agent` row from `kortix board post` (`cli`): how an agent answers. The
 *   chat session or one of its runs writes the message for the person: the
 *   outcome, with the files, artifacts or ```openui block that show it. What a
 *   session writes as its own text stays in the session.
 * - An `agent` row at turn end (`auto`): the safety net (`settleTurnReply`). A
 *   turn the person asked for that ended well with no post at all: its last
 *   text goes out, so a question is never left without an answer. The runtime
 *   asks the agent to post before that (kortixd `extensions/chat-post.ts`), so
 *   this is rare. One row per (session, turn): its id is a hash of both, so a
 *   re-sent end frame writes nothing.
 * - A `notice` row: what the agent cannot say itself (it could not start, it
 *   failed, it was stopped).
 *
 * `seq` orders one chat from 1. Each insert takes the next value with
 * `UPDATE agent_chats SET last_message_seq = last_message_seq + 1 … RETURNING`
 * in the insert's transaction: the row lock orders concurrent posts, and a
 * rolled-back insert leaves no gap.
 *
 * The chat is found from the session (`agent_chat_runs.session_id`, else
 * `agent_chats.current_session_id`), never from the request body.
 */
import type { BotMessage, BotMessageAuthor, BotMessageSource, BotMessagesQuery, BotMessagesResponse, PostChatMessageBody } from '@kortix/api-contract';
import { BOT_LIMITS } from '@kortix/api-contract';
import { sessionLifecycleCommands, sessionSandboxes, sessionTurns } from '@kortix/db';
import { agentChatMessages, agentChatRuns, agentChats, agentChatTasks, artifacts, projectSessions } from '@kortix/db/schema';
import { parseArtifactUrl } from '@kortix/sdk';
import { genuiToMarkdown } from '@kortix/sdk/genui';
import { and, asc, desc, eq, gte, ilike, inArray, lt, not, or, sql } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { artifactsAtPath, getArtifact, mayView, type Viewer } from '../../../artifacts/service';
import { resolveFeatureFlag } from '../../../feature-flags/registry';
import { logger } from '../../../lib/logger';
import { db, withDbTransaction } from '../../../shared/db';
import { captureProductEvent } from '../../../shared/product-analytics';
import { qualifiedColumn } from '../../../shared/sql-qualified-column';
import { isUuid, UUID_IN_TEXT_PATTERN } from '../../../shared/validate';
import { projectsView } from '../../../workspaces/rows';
import type { ProjectRow } from '../serializers';
import { turnPromptSource } from '../notification-recipients';
import { readLastTurnAnswer } from '../session-last-answer';
import type { SessionInvocationSource } from '../../session-lifecycle/types';
import { stoppedByUserSql } from '../../session-lifecycle/delivery-state';
import { storedSandboxTurns } from '../../session-turn-ledger';
import { readMessageOrigins } from './message-origin';
import { genuiPostProblem } from './post-genui';
import { finishAgentChatRun } from './runs';
import { botKindOf } from './task-events';
import { AgentBotError, botForbidden, botInvalid, botNotFound, type BotActor, loggedError } from './types';

type MessageRow = typeof agentChatMessages.$inferSelect;
type MessageFile = { path: string; kind: string };
/** An artifact a message hands over, as stored: its id only; the URL is built on read. */
type MessageArtifact = { artifact_id: string };

/** Most artifacts one message carries (`PostChatMessageBody.artifacts` takes as many). */
export const MESSAGE_ARTIFACTS_MAX = 10;

const UUID_SRC = UUID_IN_TEXT_PATTERN;
/** An artifact link anywhere in a text: `/workspaces|projects/<project>/artifacts/<artifact>` or `/share/artifact/<artifact>`. */
const ARTIFACT_LINK_RE = new RegExp(`/(?:(?:workspaces|projects)/(${UUID_SRC})/artifacts|share/artifact)/(${UUID_SRC})(?![0-9a-f-])`, 'gi');

/** The page that opens an artifact of a workspace: `/workspaces/<project_id>/artifacts/<artifact_id>`. Pure. */
export function artifactPagePath(projectId: string, artifactId: string): string {
  return `/workspaces/${projectId}/artifacts/${artifactId}`;
}

/**
 * The artifact a post names (`--artifact`): a bare id, or an artifact URL as
 * `parseArtifactUrl` reads it. `projectId`: the workspace the URL names, null
 * for an id or a public link. Lower-case. Null for anything else. Pure.
 */
export function artifactRefOf(raw: string): { artifactId: string; projectId: string | null } | null {
  const ref = raw.trim();
  if (isUuid(ref)) return { artifactId: ref.toLowerCase(), projectId: null };
  return parseArtifactUrl(ref);
}

/**
 * The ids of the artifact links in `text` that name `projectId` or no
 * workspace (a public link), in order of first appearance, deduplicated,
 * lower-case. Pure.
 */
export function artifactIdsInText(text: string, projectId: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(ARTIFACT_LINK_RE)) {
    if (match[1] && match[1].toLowerCase() !== projectId.toLowerCase()) continue;
    const id = match[2]!.toLowerCase();
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** The artifacts of a stored row. Pure. */
function storedArtifacts(row: Pick<MessageRow, 'artifacts'>): MessageArtifact[] {
  return Array.isArray(row.artifacts) ? row.artifacts.filter((item) => typeof item?.artifact_id === 'string') : [];
}

/** The longest file path a post may name. */
const FILE_PATH_MAX = 1_024;
/** Where a posted file may live: the workspace and the mounted drives, never the box's system files. */
const FILE_ROOTS = ['/workspace/', '/drives/'] as const;

/** A posted file's path, normalized, when it lies under `FILE_ROOTS`; else null. Pure. */
export function postedFilePath(raw: string): string | null {
  const path = raw.trim();
  if (!path.startsWith('/') || path.includes('\0')) return null;
  const normal = posix.normalize(path);
  return FILE_ROOTS.some((root) => normal.startsWith(root) && normal.length > root.length) ? normal : null;
}

/**
 * Why a posted file cannot go out as it is, or null: a page shown as a lone
 * `.html` file has no styles, images or link, so it goes out as an artifact.
 * The server refuses it too, for a sandbox with an older CLI. Pure.
 */
export function postedPageProblem(path: string): string | null {
  if (!/\.html?$/i.test(path)) return null;
  return `${posix.basename(path).slice(0, 200)}: a page goes out as an artifact, never as an .html file. Run kortix artifacts publish <the page's folder, or the .html file when it is self-contained>, then post it with --artifact <id>. If they asked for the source, post a .zip.`;
}

/**
 * Prompts that only report to the agent: such a turn may end with nothing to
 * say. Every other prompt continues what the person asked for, also one the
 * platform writes (a sign-in they finished, an approval, a restart) and the
 * report of work the agent started for them (a background session, a task):
 * that turn carries the deliverable.
 */
const REPORT_SOURCES: ReadonlySet<string> = new Set<SessionInvocationSource>([
  'system:peer-message',
  'system:cr-merged',
  'system:cr-expired',
]);
/** Session-log messages read for the turn's answer when the end frame carries no text. */
const ANSWER_READ_LIMIT = 20;

const warn = (what: string, sessionId: string) => (error: unknown) => {
  logger.warn(`[agent-bots] ${what}`, { session_id: sessionId, error: loggedError(error) });
};

/** The chat a session belongs to, with what a message from it records. */
export interface ChatOfSession {
  chatId: string;
  projectId: string;
  accountId: string;
  /** The agent the session runs: the chat's. */
  agentName: string;
  /** The person the chat belongs to. */
  userId: string;
  /**
   * `thread`: the worker of one thread. `chat`: the chat's one session from
   * before threads. `child`: background work one of them started.
   */
  trigger: 'chat' | 'child' | 'thread';
  runId: string | null;
  /** The thread a `thread` run works on; a `child` run's is its parent's. Null otherwise. */
  threadRootId: string | null;
  taskId: string | null;
  /** `kortix_v2_ux` is on in the chat's workspace. */
  flagOn: boolean;
}

/**
 * The chat `sessionId` belongs to: a run of it (chat or child), else the chat
 * whose current session it is. `projectId` limits it to one workspace. Null
 * for every other session.
 */
export async function agentChatOfSession(sessionId: string, projectId?: string): Promise<ChatOfSession | null> {
  const columns = {
    chatId: agentChats.chatId,
    projectId: agentChats.projectId,
    agentName: agentChats.agentName,
    userId: agentChats.userId,
    accountId: projectsView.accountId,
    metadata: projectsView.metadata,
  };
  const inProject = projectId ? eq(agentChats.projectId, projectId) : undefined;
  const [run] = await db
    .select({
      ...columns,
      runId: agentChatRuns.runId,
      trigger: agentChatRuns.trigger,
      threadRootId: agentChatRuns.threadRootId,
      taskId: agentChatTasks.taskId,
    })
    .from(agentChatRuns)
    .innerJoin(agentChats, eq(agentChats.chatId, agentChatRuns.chatId))
    .innerJoin(projectsView, eq(projectsView.projectId, agentChats.projectId))
    .leftJoin(agentChatTasks, eq(agentChatTasks.sessionId, agentChatRuns.sessionId))
    .where(and(eq(agentChatRuns.sessionId, sessionId), inProject))
    .limit(1);
  if (run) {
    // Only a 1:1 has an agent and a person: a run of a removed channel belongs to no chat.
    if (!run.agentName || !run.userId) return null;
    const { metadata, trigger, agentName, userId, ...rest } = run;
    return { ...rest, agentName, userId, trigger: trigger === 'child' || trigger === 'thread' ? trigger : 'chat', flagOn: resolveFeatureFlag(metadata, 'kortix_v2_ux') };
  }
  // The chat run is recorded at create, best effort: the current session still counts without it.
  const [chat] = await db
    .select(columns)
    .from(agentChats)
    .innerJoin(projectsView, eq(projectsView.projectId, agentChats.projectId))
    .where(and(eq(agentChats.currentSessionId, sessionId), inProject))
    .limit(1);
  if (!chat || !chat.agentName || !chat.userId) return null;
  const { metadata, agentName, userId, ...rest } = chat;
  return { ...rest, agentName, userId, trigger: 'chat', runId: null, threadRootId: null, taskId: null, flagOn: resolveFeatureFlag(metadata, 'kortix_v2_ux') };
}

/** A message on the wire. `projectId`: the chat's workspace, which each artifact's URL names. Pure. */
export function serializeChatMessage(row: MessageRow, projectId: string): BotMessage {
  return {
    message_id: row.messageId,
    chat_id: row.chatId,
    seq: Number(row.seq),
    author: row.author === 'person' ? 'person' : 'agent',
    user_id: row.userId,
    session_id: row.sessionId,
    run_id: row.runId,
    task_id: row.taskId,
    thread_root_id: row.threadRootId ?? null,
    agent_name: row.agentName ?? null,
    text: row.text,
    files: Array.isArray(row.files) ? row.files.map((file) => ({ path: String(file.path), kind: String(file.kind ?? '') })) : [],
    artifacts: storedArtifacts(row).map(({ artifact_id }) => ({ artifact_id, url: artifactPagePath(projectId, artifact_id) })),
    source: row.source === 'cli' || row.source === 'auto' || row.source === 'notice' ? row.source : 'person',
    created_at: row.createdAt.toISOString(),
  };
}

/** A file's kind: the lower-case extension of its name, `''` when it has none. Pure. */
export function fileKindOf(path: string): string {
  const name = path.split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
}

/** A uuid derived from `key` (a version-5 layout over sha-256): the same key always names the same message. Pure. */
export function stableMessageId(key: string): string {
  const bytes = createHash('sha256').update(key).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** The id of the safety-net post of one turn of one session. Pure. */
export function autoPostMessageId(sessionId: string, turnMessageId: string): string {
  return stableMessageId(`agent-chat-auto:${sessionId}:${turnMessageId}`);
}

interface NewMessage {
  messageId: string;
  chatId: string;
  author: BotMessageAuthor;
  source: BotMessageSource;
  userId: string | null;
  sessionId: string | null;
  runId: string | null;
  taskId: string | null;
  /** The thread's root message; null (or absent) for a top-level message. */
  threadRootId?: string | null;
  /** The agent that wrote it (`agent` rows). */
  agentName?: string | null;
  text: string;
  files: MessageFile[];
  /** Kortix artifacts it hands over; absent: none. */
  artifacts?: MessageArtifact[];
}

/** Thrown inside the insert transaction to roll back its seq: the message id is stored already. */
class AlreadyStored extends Error {}

async function messageById(messageId: string): Promise<MessageRow | null> {
  const [row] = await db.select().from(agentChatMessages).where(eq(agentChatMessages.messageId, messageId)).limit(1);
  return row ?? null;
}

/**
 * Store one message, idempotent on `messageId`. The next `seq` and the insert
 * share one transaction. Null when the chat is gone. A stored id answers that
 * row (`created: false`); the caller checks it is of the same chat.
 */
export async function insertChatMessage(input: NewMessage): Promise<{ row: MessageRow; created: boolean } | null> {
  const stored = await messageById(input.messageId);
  if (stored) return { row: stored, created: false };
  try {
    const row = await db.transaction(async (tx) => {
      const [bumped] = await tx
        .update(agentChats)
        .set({ lastMessageSeq: sql`${agentChats.lastMessageSeq} + 1` })
        .where(eq(agentChats.chatId, input.chatId))
        .returning({ seq: agentChats.lastMessageSeq });
      if (!bumped) return null;
      const [inserted] = await tx
        .insert(agentChatMessages)
        .values({ ...input, seq: Number(bumped.seq) })
        .onConflictDoNothing({ target: agentChatMessages.messageId })
        .returning();
      // A concurrent insert of the same id committed first: roll back this seq.
      if (!inserted) throw new AlreadyStored();
      return inserted;
    });
    return row ? { row, created: true } : null;
  } catch (error) {
    if (!(error instanceof AlreadyStored)) throw error;
    const raced = await messageById(input.messageId);
    return raced ? { row: raced, created: false } : null;
  }
}

/** An outcome a thread's worker cannot report itself, stored in the thread (`source: notice`). True when it is stored; a failure is logged, never thrown. */
export async function postThreadNotice(chatId: string, root: string, key: string, text: string): Promise<boolean> {
  return insertChatMessage({
    messageId: stableMessageId(`agent-chat-notice:${key}`),
    chatId,
    author: 'agent',
    source: 'notice',
    userId: null,
    sessionId: null,
    runId: null,
    taskId: null,
    threadRootId: root,
    text,
    files: [],
  }).then(
    () => true,
    (error: unknown) => {
      logger.warn('[agent-chat] notice not stored', { chat_id: chatId, error: loggedError(error) });
      return false;
    },
  );
}

/** The thread `sessionId` works on as its worker (`trigger: thread`), or null. */
export async function workerThreadOf(sessionId: string): Promise<{ chatId: string; threadRootId: string } | null> {
  const [row] = await db
    .select({ chatId: agentChatRuns.chatId, threadRootId: agentChatRuns.threadRootId })
    .from(agentChatRuns)
    .where(and(eq(agentChatRuns.sessionId, sessionId), eq(agentChatRuns.trigger, 'thread')))
    .orderBy(desc(agentChatRuns.createdAt))
    .limit(1);
  return row?.threadRootId ? { chatId: row.chatId, threadRootId: row.threadRootId } : null;
}

/** The files of a prompt's parts, by name only: a part's URL (a data URL, a signed link) is never stored. Pure. */
export function promptFiles(parts: ReadonlyArray<Record<string, unknown>>): MessageFile[] {
  const files: MessageFile[] = [];
  for (const part of parts) {
    if (part.type !== 'file') continue;
    const name = [part.filename, part.name].find((value): value is string => typeof value === 'string' && value.trim().length > 0)?.trim();
    if (name) files.push({ path: name.slice(0, FILE_PATH_MAX), kind: fileKindOf(name) });
  }
  return files;
}

/**
 * A person's prompt reached `sessionId` (`POST …/prompts`): store it in the
 * chat's DM when the session is a chat's own session and `kortix_v2_ux` is on.
 * `promptId` (the prompt's command id) is the message id, so a retry stores it
 * once. Nothing for any other session. Never throws: returns null on a
 * failure, logged.
 */
export async function insertPersonMessage(input: {
  projectId: string;
  projectMetadata: unknown;
  sessionId: string;
  userId: string;
  promptId: string;
  text: string;
  parts: ReadonlyArray<Record<string, unknown>>;
}): Promise<{ message: BotMessage; created: boolean; agentName: string } | null> {
  if (!resolveFeatureFlag(input.projectMetadata, 'kortix_v2_ux')) return null;
  try {
    const chat = await agentChatOfSession(input.sessionId, input.projectId);
    if (!chat || chat.trigger === 'child') return null;
    const stored = await insertChatMessage({
      messageId: input.promptId,
      chatId: chat.chatId,
      author: 'person',
      source: 'person',
      userId: input.userId,
      sessionId: input.sessionId,
      runId: chat.runId,
      taskId: null,
      // A prompt sent to a thread's worker directly (an older client) is a reply in its thread.
      threadRootId: chat.threadRootId,
      text: input.text.trim().slice(0, BOT_LIMITS.message_text_max),
      files: promptFiles(input.parts),
    });
    if (!stored || stored.row.chatId !== chat.chatId) return null;
    return { message: serializeChatMessage(stored.row, input.projectId), created: stored.created, agentName: chat.agentName };
  } catch (error) {
    warn('person message not stored', input.sessionId)(error);
    return null;
  }
}

/** A queued prompt's text changed (`PATCH …/prompts/:id`): its person row follows. Never throws. */
export async function editPersonMessage(projectMetadata: unknown, promptId: string, text: string): Promise<void> {
  if (!resolveFeatureFlag(projectMetadata, 'kortix_v2_ux')) return;
  await db
    .update(agentChatMessages)
    .set({ text: text.trim().slice(0, BOT_LIMITS.message_text_max) })
    .where(and(eq(agentChatMessages.messageId, promptId), eq(agentChatMessages.author, 'person')))
    .catch(warn('person message not edited', promptId));
}

/** A queued prompt was cancelled (`DELETE …/prompts/:id`): its person row goes. Never throws. */
export async function deletePersonMessage(projectMetadata: unknown, promptId: string): Promise<void> {
  if (!resolveFeatureFlag(projectMetadata, 'kortix_v2_ux')) return;
  await db
    .delete(agentChatMessages)
    .where(and(eq(agentChatMessages.messageId, promptId), eq(agentChatMessages.author, 'person')))
    .catch(warn('person message not deleted', promptId));
}

/** `%`, `_` and `\` match themselves in an ILIKE pattern. Pure. */
function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * One page of a chat's DM: the newest `limit` messages before `before`
 * (exclusive), oldest first. `q`: only messages whose text contains it,
 * case-insensitive. `has_more`: an older matching message exists.
 */
export async function listChatMessages(chatId: string, projectId: string, query: BotMessagesQuery): Promise<BotMessagesResponse> {
  const limit = Math.min(Math.max(1, query.limit ?? 50), BOT_LIMITS.messages_page_max);
  const q = query.q?.trim();
  const rows = await db
    .select()
    .from(agentChatMessages)
    .where(
      and(
        eq(agentChatMessages.chatId, chatId),
        query.before !== undefined ? lt(agentChatMessages.seq, query.before) : undefined,
        q ? ilike(agentChatMessages.text, `%${likeLiteral(q)}%`) : undefined,
        query.thread_root_id
          ? or(eq(agentChatMessages.messageId, query.thread_root_id), eq(agentChatMessages.threadRootId, query.thread_root_id))
          : undefined,
      ),
    )
    .orderBy(desc(agentChatMessages.seq))
    .limit(limit + 1);
  const page = rows.slice(0, limit).reverse();
  const posts = page.filter((row) => row.author === 'agent' && row.source !== 'notice');
  const origins = new Map((await readMessageOrigins(chatId, posts)).map((origin, index) => [posts[index]!.messageId, origin]));
  return { messages: page.map((row) => ({ ...serializeChatMessage(row, projectId), origin: origins.get(row.messageId) ?? null })), has_more: rows.length > limit };
}

/**
 * The chat of a session that calls with its own token. `403 bot_forbidden`
 * for any other caller; `404 bot_not_found` when the session is no chat
 * session or run of a Bot in this workspace, or `kortix_v2_ux` is off there.
 */
export async function ownSessionChat(project: ProjectRow, actor: BotActor, sessionId: string): Promise<ChatOfSession> {
  if (!actor.sessionId || actor.sessionId !== sessionId) throw botForbidden("Only the session's own token reads or posts its chat.");
  const chat = await agentChatOfSession(sessionId, project.projectId);
  if (!chat || !chat.flagOn) throw new AgentBotError(404, 'bot_not_found', 'This session is not an agent chat or one of its tasks.');
  // A run the chat started may run another agent (a delegate). Only the Bot's own
  // agent reads the person's chat or speaks in it as the Bot.
  if (chat.trigger === 'child' && (await sessionAgentName(sessionId)) !== chat.agentName.toLowerCase()) {
    throw botForbidden("Only the agent's own sessions read or post its chat.");
  }
  return chat;
}

async function sessionAgentName(sessionId: string): Promise<string | null> {
  const [row] = await db.select({ agentName: projectSessions.agentName }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)).limit(1);
  return row?.agentName.toLowerCase() ?? null;
}

/** The chat's whole DM, one page, read by one of its sessions (`GET …/sessions/:id/chat-messages`). */
export async function listSessionChatMessages(project: ProjectRow, actor: BotActor, sessionId: string, query: BotMessagesQuery): Promise<BotMessagesResponse> {
  const chat = await ownSessionChat(project, actor, sessionId);
  return listChatMessages(chat.chatId, chat.projectId, query);
}

/**
 * The artifacts a post names (`body.artifacts`), as ids, deduplicated, in
 * order. Each must be an artifact of the chat's workspace that the posting
 * session may view (`mayView` with its own `viewer`, as the artifact routes
 * ask). An unknown id, another workspace's, one the session may not view, and
 * a session with no artifact access (`viewer` null) all answer the same `400
 * bot_invalid`, so the answer never tells a hidden artifact from a missing one.
 */
export async function namedArtifacts(projectId: string, refs: readonly string[], viewer: Viewer | null): Promise<string[]> {
  const ids: string[] = [];
  for (const raw of refs) {
    const id = await availableArtifactId(projectId, raw, viewer);
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** The id of the artifact `raw` names (its id, its URL, or its path in Files), when `viewer` may view it; else `400 bot_invalid`. */
export async function availableArtifactId(projectId: string, raw: string, viewer: Viewer | null): Promise<string> {
  const ref = artifactRefOf(raw);
  if (viewer && ref && (!ref.projectId || ref.projectId === projectId.toLowerCase())) {
    const row = await getArtifact(projectId, ref.artifactId);
    if (row && (await mayView(row, viewer))) return ref.artifactId;
  } else if (viewer && !ref && raw.trim().startsWith('/')) {
    for (const row of await artifactsAtPath(projectId, posix.normalize(raw.trim()))) {
      if (await mayView(row, viewer)) return row.artifactId.toLowerCase();
    }
  }
  throw botInvalid(`No artifact ${raw.trim().slice(0, 200)} is available here in this workspace. Pass the id or URL of an artifact of this workspace: kortix artifacts ls --search <title> lists them.`);
}

/** No earlier message of `chatId` carries the outer `artifacts` row (one jsonb containment probe). */
const notCarriedIn = (chatId: string) =>
  sql`not exists (select 1 from ${agentChatMessages} m where m.chat_id = ${chatId}::uuid and m.artifacts @> jsonb_build_array(jsonb_build_object('artifact_id', ${qualifiedColumn(artifacts.artifactId)}::text)))`;

/**
 * The artifacts a reply of `sessionId` hands over by itself, after `named`
 * (the ones it names), at most {@link MESSAGE_ARTIFACTS_MAX} in all: the
 * workspace's artifacts whose link is in `text`, in text order, then the ones
 * the session created, oldest first. Only those no earlier message of the
 * chat carries, so each artifact is handed over once. A link in the text
 * reveals nothing new (the reader already has it); the client loads each
 * preview with the reader's own access. One query each.
 */
export async function replyArtifacts(
  chat: { chatId: string; projectId: string },
  sessionId: string,
  text: string,
  named: readonly string[] = [],
): Promise<MessageArtifact[]> {
  const ids = [...named];
  const room = () => MESSAGE_ARTIFACTS_MAX - ids.length;
  const linked = artifactIdsInText(text, chat.projectId).filter((id) => !ids.includes(id));
  if (linked.length > 0 && room() > 0) {
    const rows = await db
      .select({ artifactId: artifacts.artifactId })
      .from(artifacts)
      .where(and(eq(artifacts.projectId, chat.projectId), inArray(artifacts.artifactId, linked), notCarriedIn(chat.chatId)));
    const found = new Set(rows.map((row) => row.artifactId.toLowerCase()));
    ids.push(...linked.filter((id) => found.has(id)).slice(0, room()));
  }
  if (room() > 0) {
    const rows = await db
      .select({ artifactId: artifacts.artifactId })
      .from(artifacts)
      .where(and(eq(artifacts.projectId, chat.projectId), eq(artifacts.createdBySessionId, sessionId), notCarriedIn(chat.chatId)))
      .orderBy(asc(artifacts.createdAt))
      .limit(MESSAGE_ARTIFACTS_MAX);
    for (const row of rows) {
      const id = row.artifactId.toLowerCase();
      if (room() > 0 && !ids.includes(id)) ids.push(id);
    }
  }
  return ids.map((artifact_id) => ({ artifact_id }));
}

/**
 * A post from the chat session or one of its runs (`kortix board post`,
 * `POST …/sessions/:id/chat-messages`). `message_id`, when given, makes a
 * retry return the same message. `created`: false for a retry.
 *
 * Artifacts: the ones `body.artifacts` names ({@link namedArtifacts}, read
 * with `opts.artifactViewer`, the posting session's own artifact access),
 * then the ones the reply hands over by itself ({@link replyArtifacts}).
 */
export async function postAgentMessage(
  project: ProjectRow,
  actor: BotActor,
  sessionId: string,
  body: PostChatMessageBody,
  opts: { artifactViewer?: Viewer | null } = {},
): Promise<{ message: BotMessage; created: boolean; agentName: string }> {
  const chat = await ownSessionChat(project, actor, sessionId);
  const text = body.text.trim();
  if (!text) throw botInvalid('text is empty.');
  const genuiProblem = genuiPostProblem(text);
  if (genuiProblem) throw botInvalid(genuiProblem);
  const files: MessageFile[] = [];
  for (const file of body.files ?? []) {
    if (!file.path.trim() || file.path.length > FILE_PATH_MAX) throw botInvalid(`A file path is 1-${FILE_PATH_MAX} characters.`);
    const path = postedFilePath(file.path);
    if (!path) throw botInvalid(`A posted file lies under ${FILE_ROOTS.join(' or ')}: ${file.path.slice(0, 200)}`);
    const pageProblem = postedPageProblem(path);
    if (pageProblem) throw botInvalid(pageProblem);
    files.push({ path, kind: fileKindOf(path) });
  }
  const named = await namedArtifacts(chat.projectId, body.artifacts ?? [], opts.artifactViewer ?? null);
  const handedOver = await replyArtifacts(chat, sessionId, text, named);
  const stored = await insertChatMessage({
    messageId: body.message_id ?? randomUUID(),
    chatId: chat.chatId,
    author: 'agent',
    source: 'cli',
    userId: null,
    sessionId,
    runId: chat.runId,
    taskId: chat.taskId,
    // A thread's worker (or work it started) posts into that thread: the run decides, never the body.
    threadRootId: chat.threadRootId,
    agentName: chat.agentName || null,
    text,
    files,
    artifacts: handedOver,
  });
  if (!stored) throw botNotFound();
  if (stored.row.chatId !== chat.chatId || stored.row.author !== 'agent') throw botInvalid('message_id names another message.');
  return { message: serializeChatMessage(stored.row, chat.projectId), created: stored.created, agentName: chat.agentName };
}

/** What a turn end tells the chat (`publishTurnEnd`). */
export interface TurnReplyInput {
  sessionId: string;
  status: 'idle' | 'error';
  /** The turn's last assistant text from the end frame, already relayed to markdown; absent from an older daemon. */
  finalText?: string;
  turnMessageId: string | null;
}

/**
 * Where a turn starts, for "did it post": the turn's ledger row, else the
 * newest person message of the session, else the beginning of the chat.
 */
async function turnStartOf(chatId: string, sessionId: string, turnMessageId: string): Promise<Date> {
  const [turn] = await db
    .select({ startedAt: sessionTurns.startedAt })
    .from(sessionTurns)
    .where(and(eq(sessionTurns.sessionId, sessionId), eq(sessionTurns.messageId, turnMessageId)))
    .orderBy(desc(sessionTurns.startedAt))
    .limit(1);
  if (turn) return turn.startedAt;
  const [person] = await db
    .select({ createdAt: agentChatMessages.createdAt })
    .from(agentChatMessages)
    .where(and(eq(agentChatMessages.chatId, chatId), eq(agentChatMessages.sessionId, sessionId), eq(agentChatMessages.author, 'person')))
    .orderBy(desc(agentChatMessages.seq))
    .limit(1);
  return person?.createdAt ?? new Date(0);
}

/**
 * A chat session's turn ended: the answer the chat holds for it, as text, or
 * null when it holds none.
 *
 * A turn that posted (`kortix board post`) is answered: the session's own last
 * text is not copied beside it, whatever it says. A turn that posted nothing
 * gets the safety net, only when it ended well and a person asked for it (or a
 * reminder they set): its last text, from the end frame, else from the stored
 * session log, as one `auto` message. A report (a message from another session,
 * `REPORT_SOURCES`) may end with nothing to say, and a failed or stopped turn has no
 * answer: `settleThreadWorkerTurn` says so instead of half of one.
 *
 * Only a chat's own session, only an end with a turn id, only while
 * `kortix_v2_ux` is on. One row per turn. Never throws.
 */
export async function settleTurnReply(input: TurnReplyInput): Promise<string | null> {
  if (!input.turnMessageId) return null;
  try {
    const chat = await agentChatOfSession(input.sessionId);
    // A thread's worker or the chat's session from before threads; background work reports to its parent instead.
    if (!chat || !chat.flagOn || chat.trigger === 'child') return null;
    const since = await turnStartOf(chat.chatId, input.sessionId, input.turnMessageId);
    const [posted] = await db
      .select({ text: agentChatMessages.text })
      .from(agentChatMessages)
      .where(
        and(
          eq(agentChatMessages.chatId, chat.chatId),
          eq(agentChatMessages.sessionId, input.sessionId),
          eq(agentChatMessages.author, 'agent'),
          gte(agentChatMessages.createdAt, since),
        ),
      )
      .orderBy(desc(agentChatMessages.seq))
      .limit(1);
    if (posted) return posted.text;
    if (input.status !== 'idle' || REPORT_SOURCES.has((await turnPromptSource(input.sessionId, input.turnMessageId)) ?? '')) return null;
    // The frame's text is relayed to markdown already; the stored log's is turned into markdown here, the same way.
    const fromLog = async () =>
      genuiToMarkdown(((await readLastTurnAnswer(input.sessionId, { limit: ANSWER_READ_LIMIT, maxChars: BOT_LIMITS.message_text_max, full: true }))?.text ?? '').trim());
    const text = (input.finalText?.trim() || (await fromLog()).trim()).slice(0, BOT_LIMITS.message_text_max);
    if (!text) return null;
    const stored = await insertChatMessage({
      messageId: autoPostMessageId(input.sessionId, input.turnMessageId),
      chatId: chat.chatId,
      author: 'agent',
      source: 'auto',
      userId: null,
      sessionId: input.sessionId,
      runId: chat.runId,
      taskId: null,
      threadRootId: chat.threadRootId,
      agentName: chat.agentName || null,
      text,
      files: [],
      // The deck or page this turn made, even when the agent never named it.
      artifacts: await replyArtifacts(chat, input.sessionId, text),
    });
    if (stored?.created) {
      // Counts only, for the person whose chat it is (the bot_task_* precedent). `via: auto` is a turn the agent did not post for.
      captureProductEvent({
        userId: chat.userId,
        accountId: chat.accountId,
        event: 'bot_message_posted',
        dedupeKey: stored.row.messageId,
        properties: { project_id: chat.projectId, author: 'agent', via: 'auto', bot_kind: botKindOf(chat.agentName) },
      });
    }
    return stored?.row.text ?? null;
  } catch (error) {
    warn('turn reply not settled', input.sessionId)(error);
    return null;
  }
}

/** Say in its thread that a person stopped this turn: the message it answers is not left as if work went on. Once per turn. */
export async function postStoppedNotice(chatId: string, root: string, sessionId: string, turn: string): Promise<boolean> {
  return postThreadNotice(chatId, root, `turn-stopped:${sessionId}:${turn}`, 'Stopped before it finished. Reply to go on.');
}

/**
 * A computer stop (`POST …/stop`) ends the box with its turn, and the box is
 * often gone before its end frame arrives: for each turn a thread's worker was
 * running, its thread says it stopped. A frame that still arrives writes the
 * same row. Settle the worker even with no captured turn: otherwise the chat
 * keeps showing Working until the stale-run sweep. What the turn had written
 * stays in its session. `stoppedAt` identifies the confirmed stop generation;
 * a resumed session or a later stop must not be settled by this callback. Never throws.
 */
export async function noteStoppedTurns(sessionId: string, metadata: Record<string, unknown> | null | undefined, stoppedAt: Date): Promise<void> {
  try {
    const chat = await agentChatOfSession(sessionId);
    if (!chat?.flagOn || chat.trigger !== 'thread' || !chat.threadRootId) return;
    await withDbTransaction(async () => {
      // Same lock order as stop/wake: a resume cannot commit between this
      // generation check and the run update, even if either has to wait.
      await db.select({ sessionId: projectSessions.sessionId }).from(projectSessions)
        .where(eq(projectSessions.sessionId, sessionId)).for('update');
      const [sandbox] = await db.select({ status: sessionSandboxes.status, metadata: sessionSandboxes.metadata })
        .from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId)).for('update');
      if (sandbox?.status !== 'stopped' || sandbox.metadata?.stoppedAt !== stoppedAt.toISOString() || sandbox.metadata?.runtimeWakeId) return;
      // A reply reopens the run before claiming a wake. The session lock
      // fences new enqueues through their FK; already accepted work must also
      // survive this stop, unless Stop held it out of the delivery queue.
      const [next] = await db.select({ commandId: sessionLifecycleCommands.commandId }).from(sessionLifecycleCommands).where(and(
        eq(sessionLifecycleCommands.sessionId, sessionId),
        eq(sessionLifecycleCommands.commandType, 'continue_session'),
        not(stoppedByUserSql),
        or(inArray(sessionLifecycleCommands.status, ['queued', 'running']),
          and(eq(sessionLifecycleCommands.status, 'succeeded'), gte(sessionLifecycleCommands.createdAt, stoppedAt))),
      )).limit(1);
      if (!next) await finishAgentChatRun(sessionId, 'done');
    });
    // These captured turns belong to the confirmed stop, even if a newer wake
    // now owns the session. Fence settlement only, not their historical notice.
    const turns = storedSandboxTurns(metadata).filter((turn) => turn.messageId);
    for (const turn of turns) await postStoppedNotice(chat.chatId, chat.threadRootId, sessionId, turn.messageId!);
  } catch (error) {
    warn('stop not noted', sessionId)(error);
  }
}
